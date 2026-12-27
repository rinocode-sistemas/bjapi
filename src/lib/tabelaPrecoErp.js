const { HttpError } = require("./httpError");
const { upsertEmLote } = require("./upsertLote");
const {
  ajax,
  comSessaoDaEmpresa,
  decodeHtml,
  erroDoErp,
  mensagemDeErro,
  BeijaflorWebError,
  SessaoExpirada,
} = require("./beijaflorWeb");

// Manutenção dos produtos de uma tabela de preço no beijaflor ERP, pelos mesmos
// endpoints da tela /Cadastros/TabelaDePrecos do site (a API de mobilidade só
// lê). O ERP é o dono do preço: toda gravação vai primeiro para lá e, em
// seguida, a lista é lida de volta — é ela que diz se gravou, e é dela que sai o
// que fica no nosso banco. A mensagem da resposta só serve para explicar a recusa.
//
// A "Qtd. atacado" não existe no ERP: fica só no produto (Produto.multiploVenda).

const TELA = "/Cadastros/TabelaDePrecos";

const paraErp = (valor) => valor.toFixed(2).replace(".", ",");
const mesmoValor = (a, b) => Math.abs(a - b) < 0.005;

async function chamar(sessao, acao, campos) {
  const res = await ajax(sessao, `${TELA}/${acao}`, new URLSearchParams(campos));
  const txt = await res.text();
  if (!res.ok) {
    const motivo = mensagemDeErro(txt, res.statusText);
    throw new BeijaflorWebError(
      `A Tabela de Preços do beijaflor ERP retornou HTTP ${res.status}${motivo ? `: ${motivo}` : "."}`,
    );
  }
  return txt;
}

// ── Leitura ──────────────────────────────────────────────────────────

// "1.234,50" → 1234.5
function valorDoErp(v) {
  const n =
    typeof v === "number" ? v : Number.parseFloat(String(v).replace(/\./g, "").replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

// Uma linha que não dá para entender invalida a lista inteira: quem recebe apaga
// do nosso banco o que não estiver nela.
async function listarItens(sessao, tabela) {
  const txt = await chamar(sessao, "TrazTabelaDePrecosItens", { codigo: tabela.codigo });
  let linhas;
  try {
    linhas = JSON.parse(txt)?.data;
  } catch {
    linhas = null;
  }
  const itens = Array.isArray(linhas)
    ? linhas.map((l) => ({
        idErp: Number(l?.id),
        produtoCodigo: Number(l?.Codigo),
        valor: valorDoErp(l?.valor),
      }))
    : null;
  if (
    !itens ||
    itens.some(
      (i) =>
        !(Number.isInteger(i.idErp) && i.idErp > 0) ||
        !(Number.isInteger(i.produtoCodigo) && i.produtoCodigo > 0) ||
        i.valor === null,
    )
  ) {
    throw new BeijaflorWebError("Resposta inesperada do beijaflor ERP ao ler a tabela de preços.");
  }
  return itens;
}

// ── Gravação ─────────────────────────────────────────────────────────

// Cada uma devolve o que o ERP respondeu, em texto.
const adicionar = (sessao, tabela, produtoCodigo, valor) =>
  chamar(sessao, "AdicionarItem", {
    TabelaDePrecosCodigo: tabela.codigo,
    ProdutoCodigo: produtoCodigo,
    Valor: paraErp(valor),
  }).then((txt) => mensagemDeErro(txt));

const alterar = (sessao, tabela, item, valor) =>
  chamar(sessao, "EditarItemConfirmar", {
    __RequestVerificationToken: sessao.token,
    GrupoDeEmpresaId: tabela.grupoDeEmpresaId,
    EmpresaCodigo: tabela.empresaCodigo,
    Id: item.idErp,
    ProdutoCodigo: item.produtoCodigo,
    TabelaDePrecosCodigo: tabela.codigo,
    Valor: paraErp(valor),
    "X-Requested-With": "XMLHttpRequest",
  }).then((html) => {
    // Responde o próprio formulário, com o motivo da recusa em vermelho.
    const erro = /class="(?:text-danger|field-validation-error)[^"]*"[^>]*>([^<]+)</.exec(html);
    return erro ? decodeHtml(erro[1]).trim() : "";
  });

const remover = (sessao, item) =>
  chamar(sessao, "DeletarItem", { tabelaDePrecosItensId: item.idErp }).then((txt) =>
    mensagemDeErro(txt),
  );

// Manda a gravação e confere lendo a lista de volta, mesmo que a resposta não
// tenha chegado (demorou, caiu): só a lista diz se o ERP gravou ou não.
async function gravarEConferir(sessao, tabela, gravar, gravou) {
  let motivo = "";
  let falha = null;
  try {
    motivo = await gravar();
  } catch (err) {
    if (err instanceof SessaoExpirada) throw err; // não foi processada: repete com outra sessão
    falha = err;
  }
  const itens = await listarItens(sessao, tabela);
  if (gravou(itens)) return itens;
  throw (
    falha ??
    new BeijaflorWebError(`O beijaflor ERP não gravou a alteração${motivo ? `: ${motivo}` : "."}`)
  );
}

// ── No nosso banco ───────────────────────────────────────────────────

// Quando a loja mexeu na tabela por aqui pela última vez. Uma sincronização que
// tenha lido o ERP antes disso traz a tabela velha e não pode gravá-la por cima.
// Em memória, como o resto do controle de sincronização (instância única).
const edicoes = new Map();
const marcarEdicao = (empresaId) => edicoes.set(empresaId, Date.now());
const editadaDepoisDe = (empresaId, instante) => (edicoes.get(empresaId) ?? 0) >= instante;

// Tira do nosso banco o que saiu da tabela no ERP. `idsNoErp`: todos os itens que
// ela tem lá agora.
async function apagarItensForaDoErp(tx, tabelaDePrecosId, idsNoErp) {
  const noErp = new Set(idsNoErp);
  const daqui = await tx.tabelaDePrecosItem.findMany({
    where: { tabelaDePrecosId },
    select: { id: true, idErp: true },
  });
  const sobrando = daqui.filter((i) => !noErp.has(i.idErp)).map((i) => i.id);
  for (let i = 0; i < sobrando.length; i += 1000) {
    await tx.tabelaDePrecosItem.deleteMany({ where: { id: { in: sobrando.slice(i, i + 1000) } } });
  }
}

async function guardarItens(tx, tabela, itens) {
  await upsertEmLote(
    tx,
    "TabelaDePrecosItem",
    [
      "tabelaDePrecosId",
      "grupoDeEmpresaId",
      "empresaCodigo",
      "tabelaDePrecosCodigo",
      "idErp",
      "produtoCodigo",
      "valor",
    ],
    ["grupoDeEmpresaId", "empresaCodigo", "idErp"],
    itens.map((item) => ({
      tabelaDePrecosId: tabela.id,
      grupoDeEmpresaId: tabela.grupoDeEmpresaId,
      empresaCodigo: tabela.empresaCodigo,
      tabelaDePrecosCodigo: tabela.codigo,
      ...item,
    })),
  );
  await apagarItensForaDoErp(
    tx,
    tabela.id,
    itens.map((i) => i.idErp),
  );
}

// ── Operações ────────────────────────────────────────────────────────

async function noErp(empresa, fn) {
  if (empresa.origemCatalogo === "API") {
    throw new HttpError(409, "O catálogo desta loja vem de um ERP integrado pela API.");
  }
  if (!empresa.erpLoginCifrado || !empresa.erpSenhaCifrada) {
    throw new HttpError(400, "Salve o login e a senha do beijaflor ERP em Autenticação.");
  }
  try {
    return await comSessaoDaEmpresa(empresa, fn);
  } catch (err) {
    // Acabou de entrar e foi mandado de volta: não é a sessão, é a permissão.
    if (err instanceof SessaoExpirada) {
      throw new HttpError(
        502,
        "O beijaflor ERP não abriu a Tabela de Preços. Verifique se o usuário salvo em Autenticação tem acesso a essa tela.",
      );
    }
    throw erroDoErp(err);
  }
}

/** Lê a tabela no ERP e deixa a nossa igual. */
async function conferirTabela(prisma, empresa, tabela) {
  const itens = await noErp(empresa, (sessao) => listarItens(sessao, tabela));
  // Vazia aqui também pode ser a tabela excluída no ERP. Quem esvazia é a
  // sincronização, que recebe o cabeçalho junto.
  if (
    itens.length === 0 &&
    (await prisma.tabelaDePrecosItem.count({ where: { tabelaDePrecosId: tabela.id } })) > 0
  ) {
    throw new HttpError(
      502,
      "O beijaflor ERP devolveu esta tabela sem nenhum produto. Confira a tabela no ERP.",
    );
  }
  marcarEdicao(empresa.id);
  await prisma.$transaction((tx) => guardarItens(tx, tabela, itens), { timeout: 60000 });
}

/** Põe o produto na tabela com este valor, ou troca o valor de quem já está nela. */
async function gravarValor(prisma, empresa, tabela, produtoCodigo, valor) {
  marcarEdicao(empresa.id);
  const itens = await noErp(empresa, async (sessao) => {
    const doProduto = (lista) => lista.filter((i) => i.produtoCodigo === produtoCodigo);
    const gravou = (lista) =>
      doProduto(lista).length > 0 && doProduto(lista).every((i) => mesmoValor(i.valor, valor));

    let lista = await listarItens(sessao, tabela);
    if (gravou(lista)) return lista;
    const atuais = doProduto(lista);
    if (atuais.length === 0) {
      return gravarEConferir(
        sessao,
        tabela,
        () => adicionar(sessao, tabela, produtoCodigo, valor),
        gravou,
      );
    }
    for (const item of atuais) {
      lista = await gravarEConferir(
        sessao,
        tabela,
        () => alterar(sessao, tabela, item, valor),
        (l) => l.some((i) => i.idErp === item.idErp && mesmoValor(i.valor, valor)),
      );
    }
    return lista;
  });
  await prisma.$transaction((tx) => guardarItens(tx, tabela, itens), { timeout: 60000 });
  marcarEdicao(empresa.id);
}

/** Tira o produto da tabela. */
async function removerProduto(prisma, empresa, tabela, produtoCodigo) {
  marcarEdicao(empresa.id);
  const itens = await noErp(empresa, async (sessao) => {
    let lista = await listarItens(sessao, tabela);
    for (const item of lista.filter((i) => i.produtoCodigo === produtoCodigo)) {
      lista = await gravarEConferir(
        sessao,
        tabela,
        () => remover(sessao, item),
        (l) => !l.some((i) => i.idErp === item.idErp),
      );
    }
    return lista;
  });
  await prisma.$transaction((tx) => guardarItens(tx, tabela, itens), { timeout: 60000 });
  marcarEdicao(empresa.id);
}

module.exports = {
  apagarItensForaDoErp,
  conferirTabela,
  editadaDepoisDe,
  gravarValor,
  removerProduto,
};
