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
    `O Mercado Pago recusou o pedido (HTTP ${status})${detalhe ? `: ${detalhe}` : ""}.`,
  );
}

async function chamar(accessToken, caminho) {
  let resposta;
  let dados;
  try {
    resposta = await fetch(`${urlBase()}${caminho}`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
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

module.exports = {
  id: "mercadopago",
  nome: "Mercado Pago",
  credencialSchema,
  configSchema,
  conferirCredencial,
  conferirConfig,
  // O que a tela mostra da credencial salva, para o lojista reconhecer qual é.
  finalDaCredencial: ({ accessToken }) => accessToken.slice(-4),
};
