const { decrypt } = require("../crypto");
const mercadoPago = require("./mercadoPago");
const sicoob = require("./sicoob");

// Gateways de pagamento que a API sabe usar. Para incluir outro, criar o
// módulo dele nesta pasta com a mesma interface do mercadoPago.js e somar
// aqui: as tabelas, as rotas, o PDV e a lista do painel já atendem qualquer um.
// No painel, falta só a tela de configuração dele (front:
// src/components/gateways).
const GATEWAYS = [mercadoPago, sicoob];

function buscarGateway(id) {
  return GATEWAYS.find((g) => g.id === id) ?? null;
}

// Credencial de um GatewayPagamento. null também quando não dá para ler a salva
// (a chave de cifragem do servidor mudou): o lojista precisa informar de novo.
function credencialDe(salvo) {
  if (!salvo) return null;
  try {
    return JSON.parse(decrypt(salvo.credencialCifrada));
  } catch {
    return null;
  }
}

module.exports = { GATEWAYS, buscarGateway, credencialDe };
