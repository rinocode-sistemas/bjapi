const https = require("node:https");
const { z } = require("zod");
const { HttpError } = require("../httpError");
const { certificadoA1Schema, abrirNoSchema } = require("../certificadoA1");

// Sicoob — Pix com QR Code pela API Pix v2, o padrão do Banco Central (cobrança
// imediata, /cob): https://developers.sicoob.com.br
// Toda chamada, também a do token, apresenta o certificado A1 da loja (mTLS),
// que é o mesmo cadastrado no aplicativo dela no portal do Sicoob.
const TIMEOUT_MS = 15000;
const ESCOPOS = "cob.read cob.write";

// SICOOB_URL só é usada em teste, para apontar para um servidor falso.
const urlDoToken = () =>
  `${process.env.SICOOB_URL || "https://auth.sicoob.com.br"}/auth/realms/cooperado/protocol/openid-connect/token`;
const urlDaApi = () => `${process.env.SICOOB_URL || "https://api.sicoob.com.br"}/pix/api/v2`;

const credencialSchema = certificadoA1Schema
  .extend({
    clientId: z
      .string()
      .trim()
      .min(1, "Informe o Client ID.")
      .regex(/^[\w-]{8,100}$/, "Client ID inválido. Copie o código inteiro do portal do Sicoob."),
  })
  // Dos arquivos ficam a chave e o certificado já abertos; a senha não é guardada.
  .transform((dados, ctx) => {
    const lido = abrirNoSchema(dados, ctx);
    if (lido === z.NEVER) return z.NEVER;
    return {
      clientId: dados.clientId,
      chave: lido.chave,
      certificado: lido.certificado,
      titular: lido.titular,
      validoAte: lido.validoAte.toISOString(),
    };
  });

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALEATORIA = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// O CNPJ novo também tem letras.
const CNPJ = /^[\dA-Z]{12}\d{2}$/;

function ehCpf(digitos) {
  if (!/^\d{11}$/.test(digitos) || /^(\d)\1+$/.test(digitos)) return false;
  return [9, 10].every((n) => {
    const soma = [...digitos.slice(0, n)].reduce((s, d, i) => s + Number(d) * (n + 1 - i), 0);
    return ((soma * 10) % 11) % 10 === Number(digitos[n]);
  });
}

// A chave no formato em que o Banco Central a guarda; null se não é uma chave.
function normalizarChave(texto) {
  if (EMAIL.test(texto)) return texto.length <= 77 ? texto.toLowerCase() : null;
  if (ALEATORIA.test(texto)) return texto.toLowerCase();
  const limpo = texto.replace(/[\s.\-/()]/g, "").toUpperCase();
  if (/^\+55\d{10,11}$/.test(limpo)) return limpo;
  if (CNPJ.test(limpo) || (ehCpf(limpo) && !texto.includes("("))) return limpo;
  if (/^\d{10,11}$/.test(limpo)) return `+55${limpo}`;
  return null;
}

const configSchema = z.object({
  chavePix: z
    .string()
    .trim()
    .min(1, "Informe a chave Pix.")
    .max(100, "Chave Pix inválida.")
    .transform((texto, ctx) => {
      const chave = normalizarChave(texto);
      if (chave) return chave;
      ctx.addIssue({
        code: "custom",
        message: "Isto não parece uma chave Pix. Confira no aplicativo do Sicoob.",
      });
      return z.NEVER;
    }),
});

// Os textos de erro da API vêm em formatos diferentes: o do Banco Central, o do
// Sicoob e o do servidor na frente dos dois.
function detalheDoErro(dados) {
  const textos = [
    dados?.violacoes?.[0]?.razao,
    dados?.mensagens?.[0]?.mensagem,
    dados?.detail,
    dados?.moreInformation,
    dados?.error_description,
    dados?.message,
    dados?.title,
  ];
  return textos.find((v) => typeof v === "string" && v)?.replace(/\.$/, "");
}

const comDetalhe = (texto, dados) => {
  const detalhe = detalheDoErro(dados);
  return `${texto}${detalhe ? `: ${detalhe}` : ""}.`;
};

function erroDoServidor(status) {
  if (status === 429) {
    return new HttpError(503, "O Sicoob está ocupado agora. Tente de novo em instantes.");
  }
  if (status >= 500) {
    return new HttpError(502, "O Sicoob está fora do ar agora. Tente de novo em instantes.");
  }
  return null;
}

const certificadoRecusado = () =>
  new HttpError(
    422,
    "O Sicoob recusou o certificado. Confira se ele está válido e se é o que foi enviado no portal do Sicoob.",
  );

// Nunca repassa o 401 dele: para o painel, 401 é a sessão do lojista.
function erroDoToken({ status, dados }) {
  // Quem barra o certificado é o servidor na frente, antes de olhar o Client ID.
  if (status === 403) return certificadoRecusado();
  if (dados?.error === "invalid_scope") {
    return new HttpError(
      422,
      "O aplicativo no portal do Sicoob não tem a API Pix liberada. Inclua a API Pix nele e tente de novo.",
    );
  }
  return (
    erroDoServidor(status) ??
    new HttpError(
      422,
      "O Sicoob não aceitou o Client ID com este certificado. Confira se o Client ID foi copiado inteiro e se este é o certificado enviado no portal do Sicoob.",
    )
  );
}

function erroDaApi({ status, dados }) {
  if (status === 401 || status === 403) {
    return new HttpError(422, comDetalhe("O Sicoob não autorizou o Pix desta conta", dados));
  }
  return (
    erroDoServidor(status) ??
    new HttpError(422, comDetalhe(`O Sicoob recusou o pedido (HTTP ${status})`, dados))
  );
}

function erroDeRede(err) {
  if (err.code === "EPROTO" || err.code?.startsWith("ERR_SSL")) {
    return certificadoRecusado();
  }
  return new HttpError(502, "Não foi possível falar com o Sicoob agora. Tente de novo.");
}

// O fetch do Node não apresenta certificado; por isso o https.
function pedir(agente, url, { metodo = "GET", cabecalhos, corpo } = {}) {
  return new Promise((resolve, reject) => {
    const pedido = https.request(
      url,
      {
        method: metodo,
        agent: agente,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          Accept: "application/json",
          ...(corpo && { "Content-Length": Buffer.byteLength(corpo) }),
          ...cabecalhos,
        },
      },
      async (resposta) => {
        try {
          let texto = "";
          for await (const parte of resposta.setEncoding("utf8")) texto += parte;
          let dados = null;
          try {
            dados = JSON.parse(texto);
          } catch {
            // Página de erro do servidor: vale só o status.
          }
          resolve({ status: resposta.statusCode, dados });
        } catch (err) {
          reject(err);
        }
      },
    );
    pedido.on("error", (err) => {
      // A conexão guardada foi fechada do outro lado antes de o pedido sair.
      if (pedido.reusedSocket && err.code === "ECONNRESET") {
        resolve(pedir(agente, url, { metodo, cabecalhos, corpo }));
      } else reject(err);
    });
    pedido.end(corpo);
  });
}

// Conexão e token de cada loja, por Client ID. O PDV consulta a cobrança a cada
// poucos segundos: sem isto, cada consulta abriria duas conexões e pediria um token.
const sessoes = new Map();

function sessaoDe(credencial) {
  const { clientId, certificado, chave } = credencial;
  const aberta = sessoes.get(clientId);
  if (aberta?.certificado === certificado) return aberta;
  aberta?.agente.destroy();
  const nova = {
    certificado,
    agente: new https.Agent({ cert: certificado, key: chave, keepAlive: true, maxFreeSockets: 2 }),
    token: null,
  };
  sessoes.set(clientId, nova);
  return nova;
}

async function pedirToken(sessao, clientId) {
  const resposta = await pedir(sessao.agente, urlDoToken(), {
    metodo: "POST",
    cabecalhos: { "Content-Type": "application/x-www-form-urlencoded" },
    corpo: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      scope: ESCOPOS,
    }).toString(),
  }).catch((err) => {
    throw erroDeRede(err);
  });
  const { status, dados } = resposta;
  if (status !== 200 || !dados?.access_token) throw erroDoToken(resposta);
  // Vale 5 minutos; troca antes, para não vencer no caminho.
  const segundos = Math.max((Number(dados.expires_in) || 300) - 30, 0);
  return { valor: dados.access_token, ate: Date.now() + segundos * 1000 };
}

// Quem chega enquanto o token é pedido espera o mesmo.
async function tokenDe(sessao, clientId) {
  const guardado = await sessao.token?.catch(() => null);
  if (guardado && guardado.ate > Date.now()) return guardado.valor;
  sessao.token = pedirToken(sessao, clientId);
  return (await sessao.token).valor;
}

async function chamar(credencial, caminho, { metodo, corpo } = {}) {
  const sessao = sessaoDe(credencial);
  const tentar = async () => {
    const token = await tokenDe(sessao, credencial.clientId);
    return pedir(sessao.agente, `${urlDaApi()}${caminho}`, {
      metodo,
      cabecalhos: {
        Authorization: `Bearer ${token}`,
        client_id: credencial.clientId,
        ...(corpo && { "Content-Type": "application/json" }),
      },
      corpo: corpo && JSON.stringify(corpo),
    }).catch((err) => {
      throw erroDeRede(err);
    });
  };

  let resposta = await tentar();
  if (resposta.status === 401) {
    // O token pode ter sido cancelado antes da hora.
    sessao.token = null;
    resposta = await tentar();
  }
  if (resposta.status < 200 || resposta.status > 299) throw erroDaApi(resposta);
  return resposta.dados;
}

// O Sicoob só entrega o token a quem tem o Client ID e o certificado dele. Ele
// não diz de quem é a conta: o nome é o do certificado, que é do próprio cooperado.
async function conferirCredencial(credencial) {
  const sessao = sessaoDe(credencial);
  sessao.token = null;
  await tokenDe(sessao, credencial.clientId);
  return {
    id: credencial.clientId,
    nome: credencial.titular,
    email: null,
    teste: false,
    certificadoAte: credencial.validoAte,
  };
}

// A API manda a hora com o fuso; sem ele, é a de Brasília.
function lerData(texto) {
  const data = new Date(/(Z|[+-]\d\d:?\d\d)$/.test(texto ?? "") ? texto : `${texto}-03:00`);
  return Number.isNaN(data.getTime()) ? new Date() : data;
}

// Folga para o Pix feito no último instante aparecer na consulta.
const FOLGA_MS = 2 * 60 * 1000;

function situacaoDe({ status, pix }, expiraEm) {
  if (pix?.[0]) {
    const devolvido = (pix[0].devolucoes ?? [])
      .filter((d) => d.status === "DEVOLVIDO")
      .reduce((soma, d) => soma + Number(d.valor), 0);
    return devolvido >= Number(pix[0].valor) ? "DEVOLVIDA" : "PAGA";
  }
  if (status === "CONCLUIDA") return "PAGA";
  // A que venceu continua ATIVA no Sicoob, ou é ele quem a remove.
  if (status !== "REMOVIDA_PELO_USUARIO_RECEBEDOR" && Date.now() > expiraEm.getTime() + FOLGA_MS) {
    return "EXPIRADA";
  }
  return status?.startsWith("REMOVIDA") ? "CANCELADA" : "PENDENTE";
}

// A cobrança de lá, nos termos de CobrancaGateway.
function lerCobranca(cob, { idExterno, expiraEm }) {
  if (!cob?.status) {
    throw new HttpError(502, "O Sicoob respondeu sem os dados da cobrança. Tente de novo.");
  }
  const situacao = situacaoDe(cob, expiraEm);
  const lida = { idExterno, situacao, copiaCola: cob.brcode ?? cob.pixCopiaECola };
  const pix = cob.pix?.[0];
  if (!pix) return situacao === "PAGA" ? { ...lida, pagaEm: new Date() } : lida;
  return {
    ...lida,
    pagaEm: lerData(pix.horario),
    // A tarifa do Sicoob, quando há, não vem aqui: é cobrada à parte na conta.
    pagamento: { valorPago: Number(pix.valor), transacao: pix.endToEndId },
  };
}

const caminhoDa = (txid) => `/cob/${encodeURIComponent(txid)}`;

async function criarCobranca(credencial, { chavePix }, { id, valor, descricao, expiraEm }) {
  // O txid aceita de 26 a 35 letras e números: o UUID sem os traços tem 32.
  const txid = id.replaceAll("-", "");
  const criada = lerCobranca(
    await chamar(credencial, caminhoDa(txid), {
      metodo: "PUT",
      corpo: {
        calendario: { expiracao: Math.round((expiraEm.getTime() - Date.now()) / 1000) },
        valor: { original: valor.toFixed(2) },
        chave: chavePix,
        solicitacaoPagador: descricao.slice(0, 140),
      },
    }),
    { idExterno: txid, expiraEm },
  );
  if (!criada.copiaCola) {
    throw new HttpError(502, "O Sicoob não devolveu o QR Code. Tente de novo.");
  }
  return criada;
}

async function consultarCobranca(credencial, cobranca) {
  return lerCobranca(await chamar(credencial, caminhoDa(cobranca.idExterno)), cobranca);
}

// Quem diz como ela ficou é sempre a consulta: se o Sicoob recusou o
// cancelamento, pode ter acabado de ser paga.
async function cancelarCobranca(credencial, cobranca) {
  try {
    await chamar(credencial, caminhoDa(cobranca.idExterno), {
      metodo: "PATCH",
      corpo: { status: "REMOVIDA_PELO_USUARIO_RECEBEDOR" },
    });
  } catch (err) {
    if (err.status !== 422) throw err;
  }
  return consultarCobranca(credencial, cobranca);
}

module.exports = {
  id: "sicoob",
  nome: "Sicoob",
  credencialSchema,
  certificadoSchema: certificadoA1Schema.transform(abrirNoSchema),
  configSchema,
  conferirCredencial,
  conferirConfig: () => ({}),
  criarCobranca,
  consultarCobranca,
  cancelarCobranca,
  finalDaCredencial: ({ clientId }) => clientId.slice(-4),
};
