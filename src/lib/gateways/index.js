const mercadoPago = require("./mercadoPago");

// Gateways de pagamento que a API sabe usar. Para incluir outro, criar o
// módulo dele nesta pasta com a mesma interface do mercadoPago.js e somar
// aqui: a tabela, as rotas e a lista do painel já atendem qualquer um. No
// painel, falta só a tela de configuração dele (front:
// src/components/gateways).
const GATEWAYS = [mercadoPago];

function buscarGateway(id) {
  return GATEWAYS.find((g) => g.id === id) ?? null;
}

module.exports = { GATEWAYS, buscarGateway };
