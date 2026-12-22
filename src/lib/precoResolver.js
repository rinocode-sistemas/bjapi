// Resolve o preço de venda final de um produto, aplicando a regra:
// a tabela de preço padrão da empresa (o atacado), quando cadastrada, ainda
// válida (DataValidade não vencida) e com item para o produto, prevalece
// sobre o preço normal e sobre o preço promocional, seja o valor da tabela
// maior ou menor. Sem tabela aplicável, cai para promoção (se houver) e por
// fim para o preço normal (o varejo).
//
// Quantidade de atacado (Produto.multiploVenda, coluna "Qtd. atacado" do admin):
// com N definido, o preço da tabela só vale quando o pedido leva N ou mais
// unidades do produto ("a partir de N"); abaixo disso, o varejo. Sem N (o
// padrão), a tabela vale para qualquer quantidade, como sempre foi.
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
    itensPorProduto: new Map(tabela.itens.map((item) => [item.produtoCodigo, item.valor])),
  };
}

/** A partir de quantas unidades vale o preço da tabela; null = qualquer quantidade. */
function quantidadeMinimaAtacado(produto) {
  const minimo = produto.multiploVenda;
  return minimo != null && minimo > 1 ? minimo : null;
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
  const valorTabela = tabelaAtiva?.itensPorProduto.get(produto.codigo);
  if (valorTabela != null) {
    const minimo = quantidadeMinimaAtacado(produto);
    // Tolerância para a quantidade que chega como float no JSON.
    if (quantidade === undefined || minimo == null || quantidade >= minimo - 1e-9) {
      return { precoFinal: valorTabela, origemPreco: "tabela", tabelaDescricao: tabelaAtiva.descricao };
    }
  }
  return precoVarejo(produto);
}

// Preços da vitrine (páginas públicas): `precoFinal` é o preço de uma
// unidade; `atacado` só vem quando o preço da tabela depende de quantidade
// ({ preco, aPartirDe }), para a loja mostrar as duas faixas.
function precosDaVitrine(produto, tabelaAtiva) {
  const { precoFinal } = resolverPrecoProduto(produto, tabelaAtiva, 1);
  const valorTabela = tabelaAtiva?.itensPorProduto.get(produto.codigo);
  const minimo = quantidadeMinimaAtacado(produto);
  const atacado =
    valorTabela != null && minimo != null ? { preco: valorTabela.toString(), aPartirDe: minimo } : null;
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
