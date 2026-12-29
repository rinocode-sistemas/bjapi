const https = require("https");
const { URL } = require("url");

const BASE_URL = "https://api.beijaflorerp.com.br";

class BeijaflorApiError extends Error {}

// Sem isso, uma chamada pendurada no beijaflor segura a requisição pra
// sempre (e quem estiver esperando por ela junto).
const TIMEOUT_MS = 20000;
// As cargas em massa da sincronização (produtos, clientes, tabelas de preço)
// demoram bem mais: numa loja com ~9 mil produtos o ERP levou ~27s só pra
// começar a responder o RetornaTodosProdutos da carga inicial — com 20s a
// 1ª sincronização nunca terminava. O limite curto continua valendo pro
// resto (autenticação, envio de pedido), que precisa falhar rápido.
const TIMEOUT_CARGA_MS = 120000;

// Node's fetch recusa corpo em requisições GET ("Request with GET/HEAD method
// cannot have body"), mas a API do beijaflor exige GET com corpo em
// RetornaVendedores — por isso usamos o módulo https puro aqui, que não tem
// essa restrição.
function requestJson(urlString, { method, headers, body, timeoutMs = TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = https.request(
      {
        hostname: url.hostname,
        path: url.pathname + url.search,
        method,
        headers: {
          "Content-Type": "application/json",
          ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          let parsed = null;
          try {
            parsed = data ? JSON.parse(data) : null;
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode ?? 0, data: parsed, texto: data });
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new BeijaflorApiError("O beijaflor ERP demorou demais para responder."));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function retornaUsuario(login, senha) {
  const { status, data } = await requestJson(`${BASE_URL}/api/mobilidade/retornausuario`, {
    method: "POST",
    body: { login, senha },
  });
  // `status` no erro: quem chama separa senha recusada (4xx, ou 2xx sem
  // token) de ERP fora do ar (5xx) — ver routes/pdv.routes.js.
  if (status < 200 || status >= 300) {
    const err = new BeijaflorApiError(
      "Não foi possível autenticar no beijaflor ERP. Verifique login e senha.",
    );
    err.status = status;
    throw err;
  }
  if (!data || !data.TokenAcesso) {
    const err = new BeijaflorApiError("Resposta inesperada do beijaflor ERP ao autenticar.");
    err.status = status;
    throw err;
  }
  return data;
}

async function retornaVendedores({ token, identificacao, empresaCodigo, configuracaoInicial }) {
  const url = `${BASE_URL}/api/mobilidade/RetornaVendedores?empresaCodigo=${encodeURIComponent(empresaCodigo)}`;
  const { status, data } = await requestJson(url, {
    method: "GET",
    headers: { token },
    body: {
      identificacao,
      configuracaoinicial: configuracaoInicial ? "true" : "false",
      empresacodigo: String(empresaCodigo),
    },
  });
  if (status < 200 || status >= 300) {
    throw new BeijaflorApiError("Não foi possível buscar os vendedores no beijaflor ERP.");
  }
  if (!Array.isArray(data)) {
    throw new BeijaflorApiError("Resposta inesperada do beijaflor ERP ao buscar vendedores.");
  }
  return data;
}

async function retornaFormasPagamento({ token, identificacao, empresaCodigo, configuracaoInicial }) {
  const url = `${BASE_URL}/api/mobilidade/RetornaFormasPagamento?empresaCodigo=${encodeURIComponent(empresaCodigo)}`;
  const { status, data } = await requestJson(url, {
    method: "GET",
    headers: { token },
    body: {
      identificacao,
      configuracaoinicial: configuracaoInicial ? "true" : "false",
      empresacodigo: String(empresaCodigo),
    },
  });
  if (status < 200 || status >= 300) {
    throw new BeijaflorApiError("Não foi possível buscar as formas de pagamento no beijaflor ERP.");
  }
  if (!Array.isArray(data)) {
    throw new BeijaflorApiError("Resposta inesperada do beijaflor ERP ao buscar formas de pagamento.");
  }
  return data;
}

async function retornaTodosProdutos({ token, identificacao, empresaCodigo, configuracaoInicial }) {
  const url = `${BASE_URL}/api/mobilidade/RetornaTodosProdutos?empresaCodigo=${encodeURIComponent(empresaCodigo)}`;
  const { status, data } = await requestJson(url, {
    method: "POST",
    headers: { token },
    timeoutMs: TIMEOUT_CARGA_MS,
    body: {
      identificacao,
      configuracaoinicial: configuracaoInicial ? "true" : "false",
      empresacodigo: String(empresaCodigo),
    },
  });
  if (status < 200 || status >= 300) {
    throw new BeijaflorApiError("Não foi possível buscar os produtos no beijaflor ERP.");
  }
  if (!Array.isArray(data)) {
    throw new BeijaflorApiError("Resposta inesperada do beijaflor ERP ao buscar produtos.");
  }
  return data;
}

async function retornaTodosClientes({ token, identificacao, empresaCodigo, configuracaoInicial }) {
  const url = `${BASE_URL}/api/mobilidade/RetornaTodosClientes?empresaCodigo=${encodeURIComponent(empresaCodigo)}`;
  const { status, data } = await requestJson(url, {
    method: "POST",
    headers: { token },
    timeoutMs: TIMEOUT_CARGA_MS,
    body: {
      identificacao,
      configuracaoinicial: configuracaoInicial ? "true" : "false",
      empresacodigo: String(empresaCodigo),
    },
  });
  if (status < 200 || status >= 300) {
    throw new BeijaflorApiError("Não foi possível buscar os clientes no beijaflor ERP.");
  }
  if (!Array.isArray(data)) {
    throw new BeijaflorApiError("Resposta inesperada do beijaflor ERP ao buscar clientes.");
  }
  return data;
}

async function retornaTabelasDePrecoComItens({
  token,
  identificacao,
  empresaCodigo,
  configuracaoInicial,
}) {
  const url = `${BASE_URL}/api/mobilidade/RetornaTabelasDePrecoComItens?empresaCodigo=${encodeURIComponent(empresaCodigo)}`;
  const { status, data } = await requestJson(url, {
    method: "POST",
    headers: { token },
    timeoutMs: TIMEOUT_CARGA_MS,
    body: {
      identificacao,
      configuracaoinicial: configuracaoInicial ? "true" : "false",
      empresacodigo: String(empresaCodigo),
    },
  });
  if (status < 200 || status >= 300) {
    throw new BeijaflorApiError("Não foi possível buscar as tabelas de preço no beijaflor ERP.");
  }
  if (!Array.isArray(data)) {
    throw new BeijaflorApiError("Resposta inesperada do beijaflor ERP ao buscar tabelas de preço.");
  }
  return data;
}

// Motivo que o beijaflor deu na recusa, ou "" se não deu. A frase vem em
// `Message` (ou `erro`), ou o corpo é a própria frase. Nas falhas internas a
// `Message` é genérica ("An error has occurred.") e o motivo de verdade está
// em ExceptionMessage/InnerException: vai junto, entre parênteses.
function motivoDaRecusa(data, texto) {
  if (typeof data === "string") return data.trim();
  if (data && typeof data === "object") {
    const frase = data.Message ?? data.erro;
    let detalhe = data.ExceptionMessage ?? data.MessageDetail;
    for (let e = data.InnerException; e && typeof e === "object"; e = e.InnerException) {
      detalhe = e.ExceptionMessage ?? e.Message ?? detalhe;
    }
    if (typeof frase !== "string") return "";
    return typeof detalhe === "string" && detalhe ? `${frase} (${detalhe})` : frase;
  }
  // Página de erro do servidor (HTML) não diz nada a quem lê.
  const corpo = String(texto ?? "").trim();
  return corpo.startsWith("<") ? "" : corpo.slice(0, 500);
}

// Confirma o pedido no ERP (venda "offline", registrada pelo app mobile).
// `PedidoExterno` precisa ser único por empresa no beijaflor — em duplicata
// ele responde 400 com "Pedido já consta no beija-flor com número: X"; sinalizamos
// isso via `err.duplicado` pro chamador decidir se tenta de novo com outro id.
async function gerarVendaMobilidadeOffline({ token, venda }) {
  const { status, data, texto } = await requestJson(
    `${BASE_URL}/api/mobilidade/GerarVendaMobilidadeOffLine`,
    {
      method: "POST",
      headers: { token },
      body: venda,
    },
  );
  if (status < 200 || status >= 300) {
    const mensagem =
      motivoDaRecusa(data, texto) ||
      `O beijaflor ERP recusou o pedido sem dizer o motivo (HTTP ${status}).`;
    const err = new BeijaflorApiError(mensagem);
    err.status = status;
    err.duplicado = /já consta/i.test(mensagem);
    throw err;
  }
  if (data == null) {
    throw new BeijaflorApiError("Resposta inesperada do beijaflor ERP ao enviar o pedido.");
  }
  return data;
}

module.exports = {
  retornaUsuario,
  retornaVendedores,
  retornaFormasPagamento,
  retornaTodosProdutos,
  retornaTodosClientes,
  retornaTabelasDePrecoComItens,
  gerarVendaMobilidadeOffline,
  BeijaflorApiError,
};
