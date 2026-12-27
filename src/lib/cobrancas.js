const prisma = require("./prisma");
const { HttpError } = require("./httpError");
const { buscarGateway, credencialDe } = require("./gateways");

// Cobranças nos gateways de pagamento (o QR Code do Pix de uma venda). A
// cobrança é gravada antes de ir ao gateway, e quem pede acompanha por
// consultarCobranca até ela ser paga.

// O mínimo do Mercado Pago são 30 minutos, contados quando o pedido chega lá.
const VALIDADE_MS = 31 * 60 * 1000;

// Formas de pagamento da loja que geram a cobrança: [{ codigo, gateway: { id, nome } }].
async function formasComCobranca(empresa) {
  if (!empresa.acessoGatewayPagamento) return [];
  const formas = await prisma.formaPagamento.findMany({
    where: { empresaId: empresa.id, gatewayPagamento: { ativo: true } },
    select: { codigo: true, gatewayPagamento: { select: { gateway: true } } },
    orderBy: { nome: "asc" },
  });
  return formas.flatMap(({ codigo, gatewayPagamento }) => {
    const gateway = buscarGateway(gatewayPagamento.gateway);
    return gateway ? [{ codigo, gateway: { id: gateway.id, nome: gateway.nome } }] : [];
  });
}

// Grava a mudança se ninguém mudou a situação nesse meio-tempo (o caixa pode
// cancelar enquanto o gateway ainda responde) e devolve como ficou.
async function mudar(cobranca, dados) {
  await prisma.cobrancaGateway.updateMany({
    where: { id: cobranca.id, situacao: cobranca.situacao },
    data: dados,
  });
  return prisma.cobrancaGateway.findUniqueOrThrow({ where: { id: cobranca.id } });
}

async function criarCobranca(empresa, { id, formaPagamento, valor, referencia }) {
  const forma = await prisma.formaPagamento.findUnique({
    where: { empresaId_codigo: { empresaId: empresa.id, codigo: formaPagamento } },
    select: { gatewayPagamento: true },
  });
  const salvo = forma?.gatewayPagamento;
  const gateway = salvo && buscarGateway(salvo.gateway);
  if (!empresa.acessoGatewayPagamento || !salvo?.ativo || !gateway) {
    throw new HttpError(
      409,
      "Esta forma de pagamento não gera mais o QR Code na loja.",
      "forma_sem_gateway",
    );
  }
  const credencial = credencialDe(salvo);
  if (!credencial) {
    throw new HttpError(
      409,
      `A loja precisa informar de novo a conta do ${gateway.nome}, em Gateway de pagamento.`,
      "gateway_sem_conta",
    );
  }

  const cobranca = await prisma.cobrancaGateway.create({
    data: {
      id,
      empresaId: empresa.id,
      gateway: gateway.id,
      contaId: salvo.conta.id,
      formaPagamentoCodigo: formaPagamento,
      referencia,
      valor,
      expiraEm: new Date(Date.now() + VALIDADE_MS),
    },
  });

  let criada;
  try {
    criada = await gateway.criarCobranca(credencial, salvo.config, {
      id,
      valor,
      descricao: [empresa.nomeLoja || empresa.nome, referencia].filter(Boolean).join(" - "),
      expiraEm: cobranca.expiraEm,
    });
  } catch (err) {
    // Sem resposta, ela pode até existir lá, mas ninguém viu o QR Code: vence sozinha.
    await mudar(cobranca, { situacao: "RECUSADA", erro: err.message });
    throw err;
  }
  const salva = await mudar(cobranca, criada);
  // Cancelada enquanto o gateway criava (e por isso sem o id de lá): cancela lá também.
  if (salva.situacao === "CANCELADA") {
    const { idExterno } = criada;
    await gateway.cancelarCobranca(credencial, { ...salva, idExterno }).catch(() => {});
  }
  return salva;
}

// Vale mesmo com o gateway desligado ou a loja sem acesso: o que já foi cobrado
// pode ter sido pago.
async function acessoAoGateway(cobranca) {
  const gateway = buscarGateway(cobranca.gateway);
  const salvo = await prisma.gatewayPagamento.findUnique({
    where: {
      empresaId_gateway: { empresaId: cobranca.empresaId, gateway: cobranca.gateway },
    },
  });
  const credencial = credencialDe(salvo);
  if (!gateway || !credencial || salvo.conta.id !== cobranca.contaId) {
    throw new HttpError(
      409,
      `A conta que recebe este Pix não está mais configurada na loja. Confira o pagamento no ${gateway?.nome ?? cobranca.gateway}.`,
      "gateway_sem_conta",
    );
  }
  return { gateway, credencial };
}

function aplicar(cobranca, { situacao, pagaEm, pagamento }) {
  // Da paga só interessam a devolução e os dados do pagamento, que podem chegar
  // depois da confirmação.
  if (cobranca.situacao === "PAGA" && !["PAGA", "DEVOLVIDA"].includes(situacao)) return cobranca;
  if (situacao === cobranca.situacao && !pagamento) return cobranca;
  return mudar(cobranca, { situacao, pagaEm, pagamento });
}

async function consultarCobranca(cobranca) {
  if (!cobranca.idExterno || !["PENDENTE", "PAGA"].includes(cobranca.situacao)) return cobranca;
  const { gateway, credencial } = await acessoAoGateway(cobranca);
  return aplicar(cobranca, await gateway.consultarCobranca(credencial, cobranca));
}

// Só a pendente é cancelada: se já foi paga, volta como paga.
async function cancelarCobranca(cobranca) {
  if (cobranca.situacao !== "PENDENTE") return cobranca;
  if (!cobranca.idExterno) return mudar(cobranca, { situacao: "CANCELADA" });
  const { gateway, credencial } = await acessoAoGateway(cobranca);
  return aplicar(cobranca, await gateway.cancelarCobranca(credencial, cobranca));
}

module.exports = { formasComCobranca, criarCobranca, consultarCobranca, cancelarCobranca };
