const { Router } = require("express");
const { z } = require("zod");
const prisma = require("../lib/prisma");
const { asyncHandler } = require("../lib/asyncHandler");
const { HttpError } = require("../lib/httpError");
const { imagemValida } = require("../lib/imagemProduto");
const { QUANTIDADE_ATACADO_MAXIMA, tabelaEstaValida } = require("../lib/precoResolver");
const { conferirTabela, gravarValor, removerProduto } = require("../lib/tabelaPrecoErp");
const { authenticate, requireRole } = require("../middleware/auth");

const router = Router();

router.use(authenticate, requireRole("ADM"));

const VALOR_MAXIMO = 999999.99;

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const tabelas = await prisma.tabelaDePrecos.findMany({
      where: { empresaId: req.auth.empresaId },
      orderBy: { descricao: "asc" },
    });
    res.json(tabelas.map((t) => ({ codigo: t.codigo, descricao: t.descricao })));
  }),
);

function codigoDaRota(valor, mensagem) {
  const codigo = Number(valor);
  if (!Number.isInteger(codigo)) throw new HttpError(400, mensagem);
  return codigo;
}

async function carregar(req) {
  const codigo = codigoDaRota(req.params.codigo, "Código de tabela inválido.");
  const { empresaId } = req.auth;
  const [empresa, tabela] = await Promise.all([
    prisma.empresa.findUnique({ where: { id: empresaId } }),
    prisma.tabelaDePrecos.findFirst({ where: { empresaId, codigo } }),
  ]);
  if (!empresa) throw new HttpError(404, "Empresa não encontrada.");
  if (!tabela) throw new HttpError(404, "Tabela de preço não encontrada.");
  return { empresa, tabela };
}

function toItem({ produtoCodigo, valor }, produto) {
  return {
    produtoCodigo,
    valor: valor.toString(),
    // null: o produto está na tabela do ERP, mas ainda não chegou na loja.
    produto: produto
      ? {
          descricao: produto.descricao,
          codigoBarras: produto.codigoBarras,
          unidade: produto.unidade,
          ativo: produto.ativo,
          imagem: imagemValida(produto.imagem1),
          precoNormal: produto.precoNormal.toString(),
          precoPromocional: produto.precoPromocional.toString(),
          // A gravada, mesmo com a opção da loja desligada (`porQuantidade`).
          quantidadeAtacado: produto.multiploVenda,
        }
      : null,
  };
}

async function toTabela(empresa, tabela) {
  const registros = await prisma.tabelaDePrecosItem.findMany({
    where: { tabelaDePrecosId: tabela.id },
    select: { produtoCodigo: true, valor: true },
    orderBy: { idErp: "asc" },
  });
  // Um produto que saiu da tabela e voltou no ERP pode ter dois registros aqui
  // até a próxima conferência: vale o mais novo.
  const itens = [...new Map(registros.map((i) => [i.produtoCodigo, i])).values()];
  const produtos = await prisma.produto.findMany({
    where: { empresaId: empresa.id, codigo: { in: itens.map((i) => i.produtoCodigo) } },
  });
  const porCodigo = new Map(produtos.map((p) => [p.codigo, p]));
  const padrao = empresa.tabelaDePrecoPadraoCodigo === tabela.codigo;
  return {
    codigo: tabela.codigo,
    descricao: tabela.descricao,
    tipoDeParticipante: tabela.descricaoTipoDeParticipante,
    dataValidade: tabela.dataValidade ? tabela.dataValidade.toISOString().slice(0, 10) : null,
    vencida: !tabelaEstaValida(tabela),
    // É a tabela da loja e do PDV (Configurações).
    padrao,
    // O preço vale só a partir da Qtd. atacado de cada produto.
    porQuantidade: padrao && empresa.tabelaDePrecoPorQuantidade,
    itens: itens.map((i) => toItem(i, porCodigo.get(i.produtoCodigo))),
  };
}

router.get(
  "/:codigo",
  asyncHandler(async (req, res) => {
    const { empresa, tabela } = await carregar(req);
    res.json(await toTabela(empresa, tabela));
  }),
);

// Lê a tabela no ERP agora: o que foi mudado lá aparece sem esperar a sincronização.
router.post(
  "/:codigo/conferir",
  asyncHandler(async (req, res) => {
    const { empresa, tabela } = await carregar(req);
    await conferirTabela(prisma, empresa, tabela);
    res.json(await toTabela(empresa, tabela));
  }),
);

const itemSchema = z
  .object({
    valor: z
      .number()
      .min(0.01, "O preço de atacado precisa ser maior que zero.")
      .max(VALOR_MAXIMO, "Preço de atacado alto demais.")
      .transform((v) => Math.round(v * 100) / 100)
      .optional(),
    // null (ou 1) = o preço da tabela vale para qualquer quantidade.
    quantidadeAtacado: z
      .number()
      .int("A quantidade de atacado precisa ser um número inteiro.")
      .min(1, "A quantidade de atacado precisa ser maior que zero.")
      .max(
        QUANTIDADE_ATACADO_MAXIMA,
        `A quantidade de atacado pode ir no máximo até ${QUANTIDADE_ATACADO_MAXIMA}.`,
      )
      .nullable()
      .optional(),
  })
  .refine((d) => d.valor !== undefined || d.quantidadeAtacado !== undefined, {
    message: "Nada para gravar.",
  });

// Põe o produto na tabela ou altera o que já está nela.
router.put(
  "/:codigo/itens/:produtoCodigo",
  asyncHandler(async (req, res) => {
    const produtoCodigo = codigoDaRota(req.params.produtoCodigo, "Código de produto inválido.");
    const { valor, quantidadeAtacado } = itemSchema.parse(req.body);
    const { empresa, tabela } = await carregar(req);
    const noBanco = () =>
      prisma.tabelaDePrecosItem.findFirst({
        where: { tabelaDePrecosId: tabela.id, produtoCodigo },
      });

    const produto = await prisma.produto.findUnique({
      where: { empresaId_codigo: { empresaId: empresa.id, codigo: produtoCodigo } },
    });
    if (!produto) throw new HttpError(404, "Produto não encontrado.");
    if (valor === undefined && !(await noBanco())) {
      throw new HttpError(404, "Este produto não está mais na tabela de preço.");
    }

    // Primeiro o ERP: se ele recusar, a quantidade também não muda.
    if (valor !== undefined) await gravarValor(prisma, empresa, tabela, produtoCodigo, valor);
    const atual =
      quantidadeAtacado === undefined
        ? produto
        : await prisma.produto.update({
            where: { id: produto.id },
            // 1 é o mesmo que sem regra: grava null.
            data: { multiploVenda: quantidadeAtacado > 1 ? quantidadeAtacado : null },
          });

    const item = await noBanco();
    if (!item) throw new HttpError(409, "Este produto acabou de sair da tabela de preço.");
    res.json(toItem(item, atual));
  }),
);

router.delete(
  "/:codigo/itens/:produtoCodigo",
  asyncHandler(async (req, res) => {
    const produtoCodigo = codigoDaRota(req.params.produtoCodigo, "Código de produto inválido.");
    const { empresa, tabela } = await carregar(req);
    await removerProduto(prisma, empresa, tabela, produtoCodigo);
    res.status(204).end();
  }),
);

module.exports = router;
