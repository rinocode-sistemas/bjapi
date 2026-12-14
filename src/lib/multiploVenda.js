// Múltiplo de venda no site ("vende de N em N", ex.: refrigerante 2L só em
// fardo com 6), definido por produto no admin (Produto.multiploVenda). Sem
// valor, vale 1: qualquer quantidade, como sempre foi.

const MULTIPLO_VENDA_MAXIMO = 9999;

function multiploDoProduto(produto) {
  const multiplo = produto.multiploVenda;
  return multiplo != null && multiplo > 1 ? multiplo : 1;
}

// Quantidade aceita: com múltiplo 1, qualquer quantidade positiva (inclusive
// fração, para produto vendido por peso); acima de 1, só múltiplos inteiros
// (6, 12, 18...). Tolerância para a quantidade que chega como float no JSON.
function quantidadeRespeitaMultiplo(quantidade, multiplo) {
  if (multiplo <= 1) return quantidade > 0;
  const pacotes = quantidade / multiplo;
  return pacotes >= 1 && Math.abs(pacotes - Math.round(pacotes)) < 1e-9;
}

module.exports = { MULTIPLO_VENDA_MAXIMO, multiploDoProduto, quantidadeRespeitaMultiplo };
