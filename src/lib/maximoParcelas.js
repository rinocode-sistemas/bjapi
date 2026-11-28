// Empresa.maximoParcelas é um cache do maior "maximoParcelas" entre as
// formas de pagamento ativas no site (mostrado na vitrine como "Em até Nx")
// — recalculado sempre que uma forma de pagamento muda.
async function recalcularMaximoParcelas(db, empresaId) {
  const formasAtivas = await db.formaPagamento.findMany({
    where: { empresaId, usaNoSite: true },
    select: { maximoParcelas: true },
  });
  const maximoParcelas = formasAtivas.reduce((max, f) => Math.max(max, f.maximoParcelas), 0) || null;
  await db.empresa.update({ where: { id: empresaId }, data: { maximoParcelas } });
  return maximoParcelas;
}

module.exports = { recalcularMaximoParcelas };
