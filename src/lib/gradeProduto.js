const { imagemValida } = require("./imagemProduto");

// Variações (ProdutoGrade) de vários produtos numa consulta só, já no
// formato público da vitrine — ordenadas por tamanho (ordem, nome) e cor.
// tamanho.id/cor.id expostos são os códigos do ERP (estáveis), nunca o cuid.
// Variação "esgotada" segue a mesma regra do produto: só quando a empresa
// controla estoque (Empresa.controlaEstoque).
async function carregarGradesDosProdutos(db, empresa, produtoIds) {
  const mapa = new Map();
  if (produtoIds.length === 0) return mapa;

  const grades = await db.produtoGrade.findMany({
    where: { empresaId: empresa.id, produtoId: { in: produtoIds } },
    include: { tamanho: true, cor: true },
  });

  grades.sort(
    (a, b) =>
      (a.tamanho?.ordem ?? 0) - (b.tamanho?.ordem ?? 0) ||
      (a.tamanho?.nome ?? "").localeCompare(b.tamanho?.nome ?? "") ||
      (a.cor?.nome ?? "").localeCompare(b.cor?.nome ?? ""),
  );

  for (const g of grades) {
    const lista = mapa.get(g.produtoId) ?? [];
    lista.push({
      sku: g.sku,
      tamanho: g.tamanho ? { id: g.tamanho.codigo, nome: g.tamanho.nome } : null,
      cor: g.cor ? { id: g.cor.codigo, nome: g.cor.nome, hex: g.cor.hex } : null,
      imagem: imagemValida(g.imagem),
      esgotado: empresa.controlaEstoque === true && Number(g.saldo) <= 0,
    });
    mapa.set(g.produtoId, lista);
  }
  return mapa;
}

module.exports = { carregarGradesDosProdutos };
