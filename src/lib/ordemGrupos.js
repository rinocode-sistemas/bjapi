// Ordenação dos grupos de produtos (GrupoProduto.ordem) — compartilhada entre
// a tela do admin e a navegação de categorias da loja, pra as duas sempre
// mostrarem a mesma sequência. Grupos com ordem vêm primeiro (crescente); os
// sem ordem seguem em ordem alfabética, que é o padrão de quem nunca mexeu.
function compararGrupos(a, b) {
  const ordemA = a.ordem ?? null;
  const ordemB = b.ordem ?? null;
  if (ordemA != null && ordemB != null && ordemA !== ordemB) return ordemA - ordemB;
  if (ordemA != null && ordemB == null) return -1;
  if (ordemA == null && ordemB != null) return 1;
  return a.nome.localeCompare(b.nome, "pt-BR");
}

module.exports = { compararGrupos };
