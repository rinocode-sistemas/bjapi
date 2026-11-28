// Catálogo de permissões dos tokens de API externa (ApiToken.escopos). Só
// entra aqui o que já tem rota implementada em routes/apiExterna*.routes.js —
// escopo novo nasce junto com a rota que ele libera. O superadmin pode
// editar os escopos de um token existente, então não é preciso gerar outro
// token quando uma permissão nova surgir.
const API_ESCOPOS = [
  { codigo: "pedidos:ler", descricao: "Consultar pedidos e receber webhooks de pedido" },
  {
    codigo: "pedidos:status",
    descricao: "Alterar status de pedidos (aceitar, recusar, separação, entrega)",
  },
  {
    codigo: "catalogo:escrever",
    descricao: "Enviar grupos, tamanhos, cores, produtos, estoque e preço",
  },
  { codigo: "pagamentos:escrever", descricao: "Enviar formas de pagamento" },
  { codigo: "cupons:escrever", descricao: "Enviar cupons" },
  {
    codigo: "loja:configurar",
    descricao: "Consultar e alterar configurações da loja (horários, contato, operação)",
  },
];

const CODIGOS_ESCOPOS = API_ESCOPOS.map((e) => e.codigo);

module.exports = { API_ESCOPOS, CODIGOS_ESCOPOS };
