const { z } = require("zod");
const { HttpError } = require("../httpError");

// Mercado Pago — Pix com QR Code pela API de pagamentos (Checkout Transparente):
// https://www.mercadopago.com.br/developers/pt/reference/online-payments/checkout-api-payments/
// O Access Token da conta da loja vai em `Authorization: Bearer` e só existe
// no servidor.
const TIMEOUT_MS = 15000;

// MERCADOPAGO_URL só é usada em teste, para apontar para um servidor falso.
function urlBase() {
  return process.env.MERCADOPAGO_URL || "https://api.mercadopago.com";
}

// No painel do Mercado Pago a Public Key fica junto do Access Token e começa
// igual; o que muda é o final, um UUID.
const PUBLIC_KEY = /^(APP_USR|TEST)-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ACCESS_TOKEN = /^(APP_USR|TEST)-\S{10,}$/;

const credencialSchema = z.object({
  accessToken: z
    .string()
    .trim()
    .min(1, "Informe o Access Token.")
    .max(300, "Access Token inválido.")
    .refine((v) => !PUBLIC_KEY.test(v), "Esta é a Public Key. Copie o Access Token.")
    .refine((v) => ACCESS_TOKEN.test(v), "O Access Token do Mercado Pago começa com APP_USR-"),
});

const configSchema = z.object({
  // O Mercado Pago exige o e-mail de quem paga; vai este quando o cliente da
  // venda não informa o dele.
  emailPagador: z.string().trim().toLowerCase().email("Informe um e-mail válido."),
});

// Recusas que o lojista resolve sozinho, pelo código do Mercado Pago. As outras
// vão com o texto dele.
const RECUSAS = {
  13253:
    "A conta do Mercado Pago não tem chave Pix. Cadastre uma no aplicativo do Mercado Pago e tente de novo.",
  2034: "O Mercado Pago não aceitou o e-mail de quem paga. No painel da loja, em Gateway de pagamento, informe um que não seja o da conta que recebe.",
};

function erroDoMercadoPago(status, dados) {
  const causa = Array.isArray(dados?.cause) ? dados.cause[0] : null;
  const detalhe = [dados?.message, causa?.description, dados?.error].find(
    (v) => typeof v === "string" && v,
  );

  // Nunca repassa o 401 dele: para o painel, 401 é a sessão do lojista.
  if (status === 401) {
    return new HttpError(
      422,
      "O Mercado Pago não aceitou o Access Token. Confira se ele foi copiado inteiro e se o ambiente de produção está ativado.",
    );
  }
  if (status === 429) {
    return new HttpError(503, "O Mercado Pago está ocupado agora. Tente de novo em instantes.");
  }
  if (status >= 500) {
    return new HttpError(502, "O Mercado Pago está fora do ar agora. Tente de novo em instantes.");
  }
  return new HttpError(
    422,
    RECUSAS[causa?.code] ??
      `O Mercado Pago recusou o pedido (HTTP ${status})${detalhe ? `: ${detalhe}` : ""}.`,
  );
}

async function chamar(accessToken, caminho, { metodo = "GET", corpo, idempotencia } = {}) {
  let resposta;
  let dados;
  try {
    resposta = await fetch(`${urlBase()}${caminho}`, {
      method: metodo,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        ...(corpo && { "Content-Type": "application/json" }),
        ...(idempotencia && { "X-Idempotency-Key": idempotencia }),
      },
      body: corpo && JSON.stringify(corpo),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    dados = await resposta.json().catch(() => null);
  } catch {
    throw new HttpError(502, "Não foi possível falar com o Mercado Pago agora. Tente de novo.");
  }
  if (!resposta.ok) throw erroDoMercadoPago(resposta.status, dados);
  return dados;
}

// Dono do Access Token — é a conta que vai receber o dinheiro das vendas.
async function conferirCredencial({ accessToken }) {
  const usuario = await chamar(accessToken, "/users/me");
  if (!usuario?.id) {
    throw new HttpError(502, "O Mercado Pago não informou a conta deste Access Token.");
  }
  if (usuario.site_id && usuario.site_id !== "MLB") {
    throw new HttpError(
      422,
      "Esta conta do Mercado Pago não é do Brasil, e o Pix só funciona nas contas daqui.",
    );
  }
  return {
    id: String(usuario.id),
    nome: usuario.nickname || "",
    email: usuario.email || null,
    // Com conta ou token de teste, o QR Code não recebe dinheiro de verdade.
    teste: accessToken.startsWith("TEST-") || Boolean(usuario.tags?.includes("test_user")),
  };
}

// Regras que dependem da conta: { campo: mensagem }, vazio se está tudo certo.
function conferirConfig({ emailPagador }, conta) {
  // Erro 2034 do Mercado Pago: a conta não pode pagar para ela mesma. Sem
  // conferir aqui, só apareceria na hora da venda.
  if (conta.email && conta.email.toLowerCase() === emailPagador) {
    return { emailPagador: "Use um e-mail diferente do da conta do Mercado Pago." };
  }
  return {};
}

function situacaoDe({ status, status_detail: detalhe }) {
  switch (status) {
    case "approved":
    // Quem pagou abriu uma reclamação: até ela ser decidida, segue paga.
    case "in_mediation":
      return "PAGA";
    case "cancelled":
      return detalhe === "expired" ? "EXPIRADA" : "CANCELADA";
    case "rejected":
      return "RECUSADA";
    case "refunded":
    case "charged_back":
      return "DEVOLVIDA";
    default:
      return "PENDENTE";
  }
}

// O pagamento de lá, nos termos de CobrancaGateway.
function lerPagamento(pagamento) {
  if (!pagamento?.id) {
    throw new HttpError(502, "O Mercado Pago respondeu sem os dados da cobrança. Tente de novo.");
  }
  const lida = {
    idExterno: String(pagamento.id),
    situacao: situacaoDe(pagamento),
    copiaCola: pagamento.point_of_interaction?.transaction_data?.qr_code,
  };
  if (!pagamento.date_approved) return lida;
  const detalhes = pagamento.transaction_details ?? {};
  return {
    ...lida,
    pagaEm: new Date(pagamento.date_approved),
    pagamento: {
      valorPago: detalhes.total_paid_amount ?? pagamento.transaction_amount,
      valorLiquido: detalhes.net_received_amount,
      // Identificação do Pix no Banco Central. O Mercado Pago põe "PIX" na frente;
      // sem ele, é a mesma do comprovante de quem pagou.
      transacao: detalhes.transaction_id?.replace(/^PIX/, ""),
    },
  };
}

// Data no formato do Mercado Pago, no horário de Brasília:
// 2026-11-22T15:30:00.000-03:00.
function dataComFuso(data) {
  return new Date(data.getTime() - 3 * 60 * 60 * 1000).toISOString().replace("Z", "-03:00");
}

async function criarCobranca({ accessToken }, { emailPagador }, cobranca) {
  const criada = lerPagamento(
    await chamar(accessToken, "/v1/payments", {
      metodo: "POST",
      idempotencia: cobranca.id,
      corpo: {
        transaction_amount: cobranca.valor,
        description: cobranca.descricao,
        payment_method_id: "pix",
        payer: { email: emailPagador },
        date_of_expiration: dataComFuso(cobranca.expiraEm),
        external_reference: cobranca.id,
      },
    }),
  );
  if (!criada.copiaCola) {
    throw new HttpError(502, "O Mercado Pago não devolveu o QR Code. Tente de novo.");
  }
  return criada;
}

async function consultarCobranca({ accessToken }, { idExterno }) {
  return lerPagamento(await chamar(accessToken, `/v1/payments/${encodeURIComponent(idExterno)}`));
}

// O Mercado Pago só cancela a que ainda está pendente. Se ele recusar, o que
// vale é a situação dela lá: pode ter acabado de ser paga.
async function cancelarCobranca(credencial, cobranca) {
  try {
    const caminho = `/v1/payments/${encodeURIComponent(cobranca.idExterno)}`;
    return lerPagamento(
      await chamar(credencial.accessToken, caminho, {
        metodo: "PUT",
        corpo: { status: "cancelled" },
      }),
    );
  } catch (err) {
    if (err.status !== 422) throw err;
    return consultarCobranca(credencial, cobranca);
  }
}

module.exports = {
  id: "mercadopago",
  nome: "Mercado Pago",
  credencialSchema,
  configSchema,
  conferirCredencial,
  conferirConfig,
  criarCobranca,
  consultarCobranca,
  cancelarCobranca,
  // O que a tela mostra da credencial salva, para o lojista reconhecer qual é.
  finalDaCredencial: ({ accessToken }) => accessToken.slice(-4),
};
