const prisma = require("./prisma");

// Paginação da vitrine respeitando a ordem dos grupos definida no admin
// (GrupoProduto.ordem). A lista é uma sequência de "blocos": um por grupo
// ordenado (na ordem do lojista) e, por último, todo o resto (grupos sem
// ordem e produtos sem grupo); dentro de cada bloco, por código — o que
// sempre foi a ordem da loja. Sem nenhum grupo ordenado só existe o último
// bloco, ou seja, exatamente o comportamento de antes.
//
// Cursor "bloco:último código entregue" ("2:1534"; "3:" = início do bloco
// 3). Um número puro (cursor antigo, de antes dessa mudança) vale como
// bloco 0.
async function paginarPorOrdemDosGrupos({
  empresaId,
  filtroBase,
  gruposIndisponiveis,
  cursor,
  limite,
  umGrupoSo,
}) {
  // Filtrando um grupo só (página da categoria), a ordem entre grupos não
  // muda nada — um bloco único evita uma consulta vazia por grupo ordenado.
  const ordenados = umGrupoSo
    ? []
    : await prisma.grupoProduto.findMany({
        where: { empresaId, ordem: { not: null }, nome: { notIn: gruposIndisponiveis } },
        orderBy: { ordem: "asc" },
        select: { nome: true },
      });
  const nomesOrdenados = ordenados.map((g) => g.nome);
  const blocos = [
    ...nomesOrdenados.map((nome) => ({ grupoNome: nome })),
    nomesOrdenados.length > 0
      ? { OR: [{ grupoNome: null }, { grupoNome: { notIn: nomesOrdenados } }] }
      : {},
  ];

  let bloco = 0;
  let depoisDe = null;
  if (cursor) {
    const [parteBloco, parteCodigo] = cursor.includes(":") ? cursor.split(":") : ["0", cursor];
    const b = Number(parteBloco);
    const c = parteCodigo === "" ? null : Number(parteCodigo);
    if (Number.isInteger(b) && b >= 0) bloco = b;
    if (c != null && Number.isInteger(c)) depoisDe = c;
  }

  const pagina = [];
  let proximoCursor = null;
  while (bloco < blocos.length) {
    const faltam = limite - pagina.length;
    const lote = await prisma.produto.findMany({
      where: {
        AND: [filtroBase, blocos[bloco], ...(depoisDe != null ? [{ codigo: { gt: depoisDe } }] : [])],
      },
      orderBy: { codigo: "asc" },
      // +1 só pra saber se ainda tem mais nesse bloco.
      take: faltam + 1,
    });
    if (lote.length > faltam) {
      pagina.push(...lote.slice(0, faltam));
      const ultimoCodigo = faltam > 0 ? lote[faltam - 1].codigo : depoisDe;
      proximoCursor = `${bloco}:${ultimoCodigo ?? ""}`;
      break;
    }
    pagina.push(...lote);
    bloco += 1;
    depoisDe = null;
  }
  return { pagina, proximoCursor };
}

module.exports = { paginarPorOrdemDosGrupos };
