const express = require("express");
const { z } = require("zod");
const prisma = require("../lib/prisma");
const { asyncHandler } = require("../lib/asyncHandler");
const { HttpError } = require("../lib/httpError");
const { retornaUsuario, BeijaflorApiError } = require("../lib/beijaflorClient");
const { sincronizarEmpresaComErp } = require("../lib/sincronizarErp");
const { quantidadeMinimaAtacado, tabelaEstaValida } = require("../lib/precoResolver");
const { assinarTokenPdv } = require("../lib/pdvToken");
const { criarLimiteDeTentativas } = require("../lib/limiteTentativas");
const { authenticatePdv } = require("../middleware/pdvAuth");
const cobrancasRoutes = require("./cobrancas.routes");
const { rotasDeModelos } = require("./etiquetas.routes");

// Rotas do PDV (Frente de Caixa BF). O PDV sincroniza o resto direto no
// beijaflor (frentecaixa); daqui leva só o que existe apenas na BjStore: a
// tabela de preço padrão da loja e a "Qtd. atacado" de cada produto (se a loja
// aplica a tabela conforme a quantidade), para aplicar off-line a mesma regra
// de lib/precoResolver.js, as promoções com o preço de antes, a validade e a
// tara para a carga da balança, os modelos de etiqueta e as cobranças do
// gateway de pagamento (o QR Code do Pix da venda).
//
// Quando a empresa não usa a BjStore como fonte de preço, a resposta leva
// `codigo` = "sem_loja", "loja_inativa", "catalogo_externo" ou
// "loja_sem_login_erp": o PDV vende com o preço normal, sem erro. Qualquer
// outra falha (sem `codigo`) é erro de verdade — inclusive o 404 de rota
// inexistente numa bjapi antiga.
const router = express.Router();

const semLoja = () => new HttpError(404, "Esta empresa não tem loja na BjStore.", "sem_loja");
const lojaInativa = () =>
  new HttpError(403, "A loja desta empresa está inativa na BjStore.", "loja_inativa");

// Loja da sessão, depois do authenticatePdv. O token vale 12 h: nesse
// meio-tempo ela pode ter sido excluída ou inativada.
const carregarLoja = asyncHandler(async (req, _res, next) => {
  const empresa = await prisma.empresa.findUnique({ where: { id: req.pdv.empresaId } });
  if (!empresa) throw semLoja();
  if (!empresa.ativo) throw lojaInativa();
  req.empresa = empresa;
  req.empresaId = empresa.id;
  next();
});

const loginSchema = z.object({
  login: z.string().trim().min(1).max(100),
  senha: z.string().min(1).max(200),
});

const senhasErradas = criarLimiteDeTentativas({ maximo: 5, janelaMs: 15 * 60 * 1000 });

// 4xx, ou 2xx sem token: o ERP recusou a senha. Sem `status` (tempo
// esgotado, rede) ou 5xx: o ERP está fora do ar, o que não conta como
// tentativa errada.
function senhaRecusada(err) {
  return err instanceof BeijaflorApiError && err.status != null && err.status < 500;
}

// Mesmo login e senha do PDV (o usuário é o mesmo no frentecaixa e no
// mobilidade). A empresa sai do próprio ERP: `Id` do usuário = `codigoId`
// da loja, conferindo o `EmpresaCodigo` como em lib/sincronizarErp.js.
router.post(
  "/login",
  asyncHandler(async (req, res) => {
    const { login, senha } = loginSchema.parse(req.body);
    const chave = login.toLowerCase();

    const espera = senhasErradas.bloqueadoPor(chave);
    if (espera) {
      throw new HttpError(
        429,
        `Muitas tentativas com senha errada. Tente de novo em ${Math.ceil(espera / 60000)} min.`,
      );
    }

    let usuarioErp;
    try {
      usuarioErp = await retornaUsuario(login, senha);
    } catch (err) {
      if (senhaRecusada(err)) {
        senhasErradas.registrarFalha(chave);
        throw new HttpError(401, "Usuário ou senha inválidos.");
      }
      throw new HttpError(502, "Não foi possível falar com o beijaflor ERP agora. Tente de novo.");
    }
    senhasErradas.limpar(chave);

    const empresa = await prisma.empresa.findUnique({ where: { codigoId: String(usuarioErp.Id) } });
    if (
      !empresa ||
      (empresa.empresaCodigo && String(usuarioErp.EmpresaCodigo) !== String(empresa.empresaCodigo))
    ) {
      throw semLoja();
    }
    if (!empresa.ativo) throw lojaInativa();
    if (empresa.origemCatalogo === "API") {
      throw new HttpError(
        409,
        "O catálogo desta loja vem de outro ERP, não do beijaflor.",
        "catalogo_externo",
      );
    }
    // Sem o login do ERP salvo, a sincronização forçada de /regras-preco
    // não tem como rodar.
    if (!empresa.erpLoginCifrado || !empresa.erpSenhaCifrada) {
      throw new HttpError(
        409,
        "A loja ainda não tem o login do beijaflor ERP salvo na BjStore.",
        "loja_sem_login_erp",
      );
    }

    const { token, expiraEm } = assinarTokenPdv(empresa.id);
    res.json({ token, expiraEm, loja: { nome: empresa.nomeLoja || empresa.nome } });
  }),
);

// Uma sincronização por empresa de cada vez nesta instância: PDVs pedindo
// juntos esperam a mesma, em vez de cada um disparar outra no ERP.
const sincronizacoesEmAndamento = new Map();

function sincronizarAgora(empresa) {
  let promessa = sincronizacoesEmAndamento.get(empresa.id);
  if (!promessa) {
    promessa = sincronizarEmpresaComErp(prisma, empresa).finally(() =>
      sincronizacoesEmAndamento.delete(empresa.id),
    );
    sincronizacoesEmAndamento.set(empresa.id, promessa);
  }
  return promessa;
}

// Mesma tabela que lib/precoResolver.js usa na loja, com a validade junto:
// o PDV vende off-line e precisa parar de aplicar a tabela quando ela vencer.
async function tabelaPadrao(empresa) {
  if (empresa.tabelaDePrecoPadraoCodigo == null) return null;

  const tabela = await prisma.tabelaDePrecos.findFirst({
    where: { empresaId: empresa.id, codigo: empresa.tabelaDePrecoPadraoCodigo },
    include: { itens: { select: { produtoCodigo: true, valor: true } } },
  });
  if (!tabelaEstaValida(tabela)) return null;

  const porQuantidade = empresa.tabelaDePrecoPorQuantidade;
  const comAtacado = porQuantidade
    ? await prisma.produto.findMany({
        where: { empresaId: empresa.id, multiploVenda: { gt: 1 } },
        select: { codigo: true, multiploVenda: true },
      })
    : [];
  const aPartirDe = new Map(
    comAtacado.map((p) => [p.codigo, quantidadeMinimaAtacado(p, porQuantidade)]),
  );

  return {
    codigo: tabela.codigo,
    descricao: tabela.descricao,
    // Data (AAAA-MM-DD): a tabela vale até o fim desse dia.
    dataValidade: tabela.dataValidade ? tabela.dataValidade.toISOString().slice(0, 10) : null,
    itens: tabela.itens.map((item) => ({
      produtoCodigo: item.produtoCodigo,
      valor: Number(item.valor),
      // A partir de quantas unidades vale `valor`; null = qualquer quantidade.
      aPartirDe: aPartirDe.get(item.produtoCodigo) ?? null,
    })),
  };
}

// Produtos em promoção, com o preço de antes: o preço que o PDV recebe do
// frentecaixa já é o promocional, e a etiqueta pode levar os dois.
async function promocoesDaLoja(empresa) {
  const produtos = await prisma.produto.findMany({
    where: { empresaId: empresa.id, ativo: true, precoPromocional: { gt: 0 } },
    select: { codigo: true, precoNormal: true, precoPromocional: true },
  });
  return produtos.map((p) => ({
    produtoCodigo: p.codigo,
    precoNormal: Number(p.precoNormal),
    precoPromocional: Number(p.precoPromocional),
  }));
}

// Validade e tara do cadastro, para a carga da balança: o frentecaixa, de onde o
// PDV tira os produtos, manda as duas zeradas em todos.
async function dadosDaBalanca(empresa) {
  const produtos = await prisma.produto.findMany({
    where: {
      empresaId: empresa.id,
      ativo: true,
      OR: [{ validadeDias: { gt: 0 } }, { tara: { gt: 0 } }],
    },
    select: { codigo: true, validadeDias: true, tara: true },
  });
  return produtos.map((p) => ({
    produtoCodigo: p.codigo,
    validadeDias: p.validadeDias ?? 0,
    // Em kg.
    tara: Number(p.tara),
  }));
}

// Sempre sincroniza a loja com o ERP antes de responder, para o PDV nunca
// levar tabela desatualizada. Se o ERP falhar, responde erro (502) em vez
// de dados velhos: o PDV mantém as regras que já tem.
router.get(
  "/regras-preco",
  authenticatePdv,
  carregarLoja,
  asyncHandler(async (req, res) => {
    const { empresa } = req;
    let resultado;
    try {
      resultado = await sincronizarAgora(empresa);
    } catch (err) {
      if (err instanceof HttpError || err instanceof BeijaflorApiError) {
        throw new HttpError(502, `Não deu para atualizar os dados com o beijaflor ERP: ${err.message}`);
      }
      throw err;
    }

    const [tabela, promocoes, balanca] = await Promise.all([
      tabelaPadrao(empresa),
      promocoesDaLoja(empresa),
      dadosDaBalanca(empresa),
    ]);
    res.json({ sincronizadoEm: resultado.ultimaSincronizacao, tabela, promocoes, balanca });
  }),
);

// Os mesmos modelos do admin (menu Etiquetas): o PDV lista, cria, altera e
// exclui.
router.use("/etiquetas-modelos", authenticatePdv, carregarLoja, rotasDeModelos);

router.use("/cobrancas", authenticatePdv, carregarLoja, cobrancasRoutes);

module.exports = router;
