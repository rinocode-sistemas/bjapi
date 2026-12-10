const { decrypt } = require("./crypto");

// Cliente do SITE do beijaflor ERP (app.beijaflorerp.com.br) — o mesmo que o
// lojista usa no navegador, não a API de mobilidade (beijaflorClient.js).
// Algumas operações (ex.: faturar pedido) só existem nas telas do site, então
// entramos com o login/senha do ERP da loja e chamamos os mesmos endpoints
// AJAX que as telas chamam, sem emular um navegador. Portado do protótipo
// validado no alterfiscal (beijaflor.server.ts).

const BASE_URL = "https://app.beijaflorerp.com.br";
const ORIGEM = new URL(BASE_URL).origin;
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const TIMEOUT_MS = 20000;

class BeijaflorWebError extends Error {}

// O site redireciona pro login quando a sessão cai — nesse caso a requisição
// não foi processada, então repetir com uma sessão nova é seguro.
class SessaoExpirada extends BeijaflorWebError {
  constructor() {
    super("Sessão do beijaflor ERP expirada.");
  }
}

// ── HTTP ─────────────────────────────────────────────────────────────

function cookieHeader(jar) {
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function guardaCookies(jar, res) {
  for (const c of res.headers.getSetCookie()) {
    const [par] = c.split(";");
    const i = par.indexOf("=");
    if (i > 0) jar[par.slice(0, i).trim()] = par.slice(i + 1).trim();
  }
}

// Só segue caminhos do próprio site: os cookies de sessão nunca podem ir pra
// outro host, nem que um redirecionamento aponte pra fora.
function urlDoSite(caminho) {
  const url = new URL(caminho, BASE_URL);
  if (url.origin !== ORIGEM) {
    throw new BeijaflorWebError(`Redirecionamento inesperado do beijaflor ERP para ${url.origin}.`);
  }
  return url.href;
}

async function req(jar, caminho, { method = "GET", body, headers = {}, timeoutMs = TIMEOUT_MS } = {}) {
  const res = await fetch(urlDoSite(caminho), {
    method,
    body: body ?? null,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "User-Agent": UA,
      Cookie: cookieHeader(jar),
      ...(body ? { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" } : {}),
      ...headers,
    },
  });
  guardaCookies(jar, res);
  return res;
}

// Chamada AJAX autenticada; o site redireciona pro login quando a sessão cai
// (e também quando falta o header X-Requested-With).
async function ajax(sessao, caminho, body, { timeoutMs } = {}) {
  const res = await req(sessao.cookies, caminho, {
    method: body ? "POST" : "GET",
    body,
    timeoutMs,
    headers: { "X-Requested-With": "XMLHttpRequest", __RequestVerificationToken: sessao.token },
  });
  if (res.status >= 300 && res.status < 400) {
    await res.arrayBuffer().catch(() => {});
    throw new SessaoExpirada();
  }
  return res;
}

function decodeHtml(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

// Token antifalsificação do ASP.NET MVC (@Html.AntiForgeryToken), em
// qualquer ordem de atributos do <input>.
function tokenDe(html) {
  for (const m of html.matchAll(/<input\b[^>]*>/gi)) {
    if (!/\sname="__RequestVerificationToken"/i.test(m[0])) continue;
    const valor = /\svalue="([^"]*)"/i.exec(m[0]);
    if (valor) return decodeHtml(valor[1]);
  }
  throw new BeijaflorWebError("Token de verificação não encontrado na página do beijaflor ERP.");
}

// ── Login ────────────────────────────────────────────────────────────

async function entrar(login, senha) {
  const jar = {};
  const pagina = await req(jar, "/Site/Entrar");
  const body = new URLSearchParams({
    __RequestVerificationToken: tokenDe(await pagina.text()),
    Login: login,
    Senha: senha,
  });
  const res = await req(jar, "/Site/Entrar", { method: "POST", body });
  await res.arrayBuffer();
  if (res.status !== 302 || !jar[".ASPXAUTH"]) {
    throw new BeijaflorWebError(
      "Não foi possível entrar no site do beijaflor ERP. Verifique login e senha da integração.",
    );
  }

  // Segue os redirecionamentos (seleção de empresa → /Home).
  let destino = res.headers.get("location");
  for (let i = 0; destino && i < 5; i++) {
    const r = await req(jar, destino);
    await r.arrayBuffer();
    if (r.status < 300 || r.status >= 400) {
      if (destino.includes("SelecionaEmpresa")) {
        throw new BeijaflorWebError(
          "O usuário do beijaflor ERP tem acesso a mais de uma empresa — a seleção de empresa ainda não é suportada.",
        );
      }
      break;
    }
    destino = r.headers.get("location");
  }

  // O token das chamadas AJAX vem de uma tela já logada — a mesma do
  // protótipo (cadastro de produtos), que é o caminho já testado.
  const tela = await req(jar, "/Cadastros/Produto");
  if (tela.status !== 200) {
    await tela.arrayBuffer().catch(() => {});
    throw new BeijaflorWebError("Não foi possível abrir o site do beijaflor ERP depois do login.");
  }
  return { cookies: jar, token: tokenDe(await tela.text()) };
}

// ── Sessão por loja ──────────────────────────────────────────────────

// Cache em memória (por instância) pra não refazer o login (~5 requisições)
// a cada chamada. A chave inclui as credenciais cifradas: elas ganham IV novo
// a cada gravação, então trocar login/senha na tela de integração invalida a
// sessão guardada.
const SESSAO_TTL_MS = 10 * 60 * 1000;
const sessoes = new Map();

async function obterSessao(empresa, renovar) {
  const chave = `${empresa.erpLoginCifrado}|${empresa.erpSenhaCifrada}`;
  const atual = sessoes.get(empresa.id);
  if (!renovar && atual && atual.chave === chave && atual.expira > Date.now()) return atual.sessao;
  sessoes.delete(empresa.id);
  const sessao = await entrar(decrypt(empresa.erpLoginCifrado), decrypt(empresa.erpSenhaCifrada));
  sessoes.set(empresa.id, { chave, sessao, expira: Date.now() + SESSAO_TTL_MS });
  return sessao;
}

// Uma operação por vez em cada loja: a sessão guardada é compartilhada, e as
// telas do site podem guardar estado na sessão do ERP (ex.: a tela de
// pagamento aberta) — duas operações intercaladas poderiam se misturar.
const filas = new Map();

function emFila(chave, fn) {
  const anterior = filas.get(chave) ?? Promise.resolve();
  const atual = anterior.then(fn);
  const cauda = atual.catch(() => {});
  filas.set(chave, cauda);
  cauda.then(() => {
    if (filas.get(chave) === cauda) filas.delete(chave);
  });
  return atual;
}

// Roda `fn(sessao)` com a sessão da loja; se ela tiver caído (SessaoExpirada),
// entra de novo e repete uma única vez. `fn` só pode deixar SessaoExpirada
// escapar quando nada foi processado no ERP.
function comSessaoDaEmpresa(empresa, fn) {
  return emFila(empresa.id, async () => {
    for (let tentativa = 0; ; tentativa++) {
      const sessao = await obterSessao(empresa, tentativa > 0);
      try {
        return await fn(sessao);
      } catch (err) {
        if (err instanceof SessaoExpirada && tentativa === 0) continue;
        if (err instanceof SessaoExpirada) sessoes.delete(empresa.id);
        throw err;
      }
    }
  });
}

module.exports = { ajax, comSessaoDaEmpresa, decodeHtml, BeijaflorWebError, SessaoExpirada };
