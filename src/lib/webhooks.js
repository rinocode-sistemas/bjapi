const crypto = require("crypto");
const prisma = require("./prisma");
const { encrypt, decrypt } = require("./crypto");
const { unidadesDosPedidos, toPedidoExterno } = require("./pedidoSerializer");

// Webhooks da API externa — avisam o ERP de terceiro sobre eventos de pedido
// sem ele precisar ficar consultando /v1/pedidos.
//
// Garantia de entrega (outbox): o evento é gravado em WebhookEntrega ANTES
// de qualquer tentativa. A primeira tentativa sai logo em seguida (sem
// bloquear quem gerou o evento); se falhar, o agendador retenta com backoff.
// Cada entrega tem um id próprio (enviado no corpo e no header) — o ERP deve
// usá-lo pra descartar duplicatas, já que a entrega é "pelo menos uma vez".

const EVENTOS = {
  PEDIDO_CRIADO: "pedido.criado",
  PEDIDO_STATUS_ALTERADO: "pedido.status_alterado",
  TESTE: "teste",
};

// Minutos até a próxima tentativa, por número de tentativas já feitas —
// esgotou a lista, a entrega vira FALHOU (~41h depois do evento).
const BACKOFF_MINUTOS = [1, 5, 15, 60, 180, 360, 720, 1440];
const TIMEOUT_MS = 10 * 1000;
// "Reserva" de uma entrega enquanto está sendo enviada — impede que a
// tentativa imediata e o agendador mandem a mesma entrega ao mesmo tempo.
const RESERVA_MS = 2 * 60 * 1000;
const INTERVALO_AGENDADOR_MS = 60 * 1000;
const LOTE_AGENDADOR = 50;

function gerarSegredoWebhook() {
  const segredo = "whsec_" + crypto.randomBytes(24).toString("base64url");
  return { segredo, cifrado: encrypt(segredo) };
}

function assinar(segredo, timestamp, corpo) {
  return crypto.createHmac("sha256", segredo).update(`${timestamp}.${corpo}`, "utf8").digest("hex");
}

// Tokens que recebem eventos de pedido da empresa: ativos, com URL e com
// permissão de ler pedidos (webhook é só outro jeito de ler).
async function tokensDestino(empresaId, excetoTokenId) {
  const agora = new Date();
  return prisma.apiToken.findMany({
    where: {
      empresaId,
      revogadoEm: null,
      webhookUrl: { not: null },
      webhookSegredoCifrado: { not: null },
      escopos: { has: "pedidos:ler" },
      OR: [{ expiraEm: null }, { expiraEm: { gt: agora } }],
      ...(excetoTokenId ? { id: { not: excetoTokenId } } : {}),
    },
    select: { id: true },
  });
}

async function enfileirarEventoPedido(empresaId, evento, pedidoId, { excetoTokenId } = {}) {
  const tokens = await tokensDestino(empresaId, excetoTokenId);
  if (tokens.length === 0) return [];

  const pedido = await prisma.pedido.findUnique({
    where: { id: pedidoId },
    include: { itens: true, pagamentos: true },
  });
  if (!pedido) return [];
  const unidades = await unidadesDosPedidos(empresaId, [pedido]);
  const dados = toPedidoExterno(pedido, unidades);

  const entregas = await prisma.$transaction(
    tokens.map((t) =>
      prisma.webhookEntrega.create({ data: { apiTokenId: t.id, evento, payload: dados }, select: { id: true } }),
    ),
  );
  return entregas.map((e) => e.id);
}

// Tenta UMA entrega. Nunca lança — o resultado fica gravado na própria linha.
async function entregarWebhook(entregaId) {
  const agora = new Date();
  // Reserva atômica: só segue quem conseguir mover a linha (PENDENTE e já
  // vencida) — a outra tentativa concorrente recebe count 0 e desiste.
  const { count } = await prisma.webhookEntrega.updateMany({
    where: { id: entregaId, status: "PENDENTE", proximaTentativaEm: { lte: agora } },
    data: { proximaTentativaEm: new Date(agora.getTime() + RESERVA_MS) },
  });
  if (count === 0) return null;

  const entrega = await prisma.webhookEntrega.findUnique({
    where: { id: entregaId },
    include: { apiToken: { select: { webhookUrl: true, webhookSegredoCifrado: true, revogadoEm: true } } },
  });
  const { apiToken } = entrega;

  if (!apiToken.webhookUrl || !apiToken.webhookSegredoCifrado || apiToken.revogadoEm) {
    return prisma.webhookEntrega.update({
      where: { id: entregaId },
      data: { status: "FALHOU", ultimoErro: "Token revogado ou sem webhook configurado." },
    });
  }

  const corpo = JSON.stringify({
    id: entrega.id,
    evento: entrega.evento,
    criadoEm: entrega.createdAt.toISOString(),
    dados: entrega.payload,
  });
  const timestamp = Math.floor(Date.now() / 1000);

  let statusHttp = null;
  let erro = null;
  try {
    const resposta = await fetch(apiToken.webhookUrl, {
      method: "POST",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "BFStore-Webhooks/1.0",
        "X-BFStore-Evento": entrega.evento,
        "X-BFStore-Entrega": entrega.id,
        "X-BFStore-Assinatura": `t=${timestamp},v1=${assinar(decrypt(apiToken.webhookSegredoCifrado), timestamp, corpo)}`,
      },
      body: corpo,
    });
    statusHttp = resposta.status;
    if (!resposta.ok) erro = `HTTP ${resposta.status}`;
  } catch (err) {
    erro = err?.name === "TimeoutError" ? `Sem resposta em ${TIMEOUT_MS / 1000}s.` : String(err?.message || err);
  }

  const tentativas = entrega.tentativas + 1;
  if (!erro) {
    return prisma.webhookEntrega.update({
      where: { id: entregaId },
      data: { status: "ENTREGUE", tentativas, ultimoStatusHttp: statusHttp, ultimoErro: null, entregueEm: new Date() },
    });
  }

  const esperaMin = BACKOFF_MINUTOS[tentativas - 1];
  return prisma.webhookEntrega.update({
    where: { id: entregaId },
    data: {
      tentativas,
      ultimoStatusHttp: statusHttp,
      ultimoErro: erro.slice(0, 1000),
      ...(esperaMin == null
        ? { status: "FALHOU" }
        : { proximaTentativaEm: new Date(Date.now() + esperaMin * 60 * 1000) }),
    },
  });
}

// Ponto de entrada das rotas — grava os eventos e dispara a 1ª tentativa
// sem await (não pode atrasar a criação do pedido pro cliente). Nunca lança.
function dispararEventoPedido(empresaId, evento, pedidoId, opts) {
  enfileirarEventoPedido(empresaId, evento, pedidoId, opts)
    .then((ids) => Promise.allSettled(ids.map(entregarWebhook)))
    .catch((err) => console.error(`[webhook] falha ao enfileirar ${evento}:`, err));
}

async function processarWebhooksPendentes() {
  const pendentes = await prisma.webhookEntrega.findMany({
    where: { status: "PENDENTE", proximaTentativaEm: { lte: new Date() } },
    orderBy: { proximaTentativaEm: "asc" },
    take: LOTE_AGENDADOR,
    select: { id: true },
  });
  for (const { id } of pendentes) {
    await entregarWebhook(id).catch((err) => console.error(`[webhook] entrega ${id}:`, err));
  }
}

// Chamar uma vez na subida do servidor (ver index.js).
function iniciarWebhookScheduler() {
  setInterval(() => {
    processarWebhooksPendentes().catch((err) => console.error("[webhook] ciclo falhou:", err));
  }, INTERVALO_AGENDADOR_MS);
}

module.exports = {
  EVENTOS,
  gerarSegredoWebhook,
  dispararEventoPedido,
  entregarWebhook,
  iniciarWebhookScheduler,
};
