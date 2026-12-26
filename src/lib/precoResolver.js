// Resolve o preço de venda final de um produto, aplicando a regra:
// a tabela de preço padrão da empresa, quando cadastrada, ainda
// válida (DataValidade não vencida) e com item para o produto, prevalece
// sobre o preço normal, seja o valor da tabela maior ou menor. Em dois casos
// vale o menor preço: a tabela perde para a promoção mais barata e, quando
// depende de quantidade (abaixo), para o preço normal mais barato (levar mais
// nunca encarece). Sem tabela aplicável, cai para promoção (se houver) e por
// fim para o preço normal (o varejo).
//
// Preço conforme a quantidade (o atacado): só na loja que liga a opção ao lado
// da tabela, nas Configurações (Empresa.tabelaDePrecoPorQuantidade). Nela, no
// produto com quantidade N (Produto.multiploVenda, coluna "Qtd. atacado" do
// admin) o preço da tabela só vale quando o pedido leva N ou mais unidades
// dele ("a partir de N"); abaixo disso, o varejo. Com a opção desligada (o
// padrão) ou no produto sem N, a tabela vale para qualquer quantidade.
//
// O PDV vende off-line com a mesma regra (shared/preco.ts, no projeto Frente de
// Caixa BF): mudou aqui, mudar lá.
//
// Módulo puro/reutilizável: não depende de req/res, apenas de `prisma` e dos
// registros já carregados.

const QUANTIDADE_ATACADO_MAXIMA = 9999;

function tabelaEstaValida(tabela) {
  if (!tabela) return false;
  if (!tabela.dataValidade) return true;
  const hoje = new Date();
  hoje.setHours(0, 0, 0, 0);
  return new Date(tabela.dataValidade) >= hoje;
}

async function carregarTabelaAtivaDaEmpresa(prisma, empresa) {
  if (empresa.tabelaDePrecoPadraoCodigo == null) return null;

  const tabela = await prisma.tabelaDePrecos.findFirst({
    where: { empresaId: empresa.id, codigo: empresa.tabelaDePrecoPadraoCodigo },
    include: { itens: true },
  });
  if (!tabelaEstaValida(tabela)) return null;

  return {
    descricao: tabela.descricao,
    porQuantidade: empresa.tabelaDePrecoPorQuantidade,
    itensPorProduto: new Map(tabela.itens.map((item) => [item.produtoCodigo, item.valor])),
  };
}

/**
 * A partir de quantas unidades vale o preço da tabela; null = qualquer
 * quantidade. `porQuantidade`: a opção da loja (Empresa.tabelaDePrecoPorQuantidade).
 */
function quantidadeMinimaAtacado(produto, porQuantidade) {
  const minimo = produto.multiploVenda;
  return porQuantidade && minimo != null && minimo > 1 ? minimo : null;
}

function precoVarejo(produto) {
  if (Number(produto.precoPromocional) > 0) {
    return { precoFinal: produto.precoPromocional, origemPreco: "promocao", tabelaDescricao: null };
  }
  return { precoFinal: produto.precoNormal, origemPreco: "normal", tabelaDescricao: null };
}

// `quantidade`: quantas unidades do produto o pedido leva (somando as linhas
// do carrinho). Sem ela (admin, etiquetas), o preço da tabela, como se a
// quantidade de atacado já estivesse atingida.
function resolverPrecoProduto(produto, tabelaAtiva, quantidade) {
  const varejo = precoVarejo(produto);
  const valorTabela = tabelaAtiva?.itensPorProduto.get(produto.codigo);
  if (valorTabela == null) return varejo;

  const minimo = quantidadeMinimaAtacado(produto, tabelaAtiva.porQuantidade);
  // Tolerância para a quantidade que chega como float no JSON.
  if (quantidade !== undefined && minimo != null && quantidade < minimo - 1e-9) return varejo;

  const valeOMenor = varejo.origemPreco === "promocao" || minimo != null;
  const precoDoVarejo = Number(varejo.precoFinal);
  if (valeOMenor && precoDoVarejo > 0 && precoDoVarejo < Number(valorTabela)) return varejo;

  return { precoFinal: valorTabela, origemPreco: "tabela", tabelaDescricao: tabelaAtiva.descricao };
}

// Preços da vitrine (páginas públicas): `precoFinal` é o preço de uma
// unidade; `atacado` só vem quando o preço da tabela depende de quantidade e
// vale ao atingi-la ({ preco, aPartirDe }), para a loja mostrar as duas faixas.
function precosDaVitrine(produto, tabelaAtiva) {
  const { precoFinal } = resolverPrecoProduto(produto, tabelaAtiva, 1);
  const minimo = quantidadeMinimaAtacado(produto, tabelaAtiva?.porQuantidade);
  const comMinimo = minimo != null ? resolverPrecoProduto(produto, tabelaAtiva, minimo) : null;
  const atacado =
    comMinimo?.origemPreco === "tabela" ? { preco: comMinimo.precoFinal.toString(), aPartirDe: minimo } : null;
  return { precoFinal, atacado };
}

module.exports = {
  QUANTIDADE_ATACADO_MAXIMA,
  carregarTabelaAtivaDaEmpresa,
  resolverPrecoProduto,
  precosDaVitrine,
  quantidadeMinimaAtacado,
  tabelaEstaValida,
};
