const { decrypt } = require("./crypto");
const { HttpError } = require("./httpError");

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

// ── Mensagens ─────────────────────────────────────────────────────────

const MOTIVOS_GENERICOS = /^(bad request|internal server error|ok|)$/i;

// Texto legível de uma resposta de erro do ERP — "" quando não há nada útil.
// Aceita texto JSON ("\"Caixa fechado\""), objeto ({ Message | msg | ... }),
// lista de validação ([{ ErrorMessage }]), HTML (título ou texto sem as tags)
// e, por último, o motivo do status HTTP (HttpStatusCodeResult(400, "...")).
function mensagemDeErro(txt, statusText) {
  const limpo = (s) => decodeHtml(String(s)).replace(/\s+/g, " ").trim().slice(0, 300);
  let j;
  let ehJson = false;
  try {
    j = JSON.parse(txt);
    ehJson = true;
  } catch {
    /* texto ou HTML */
  }
  if (ehJson) {
    if (typeof j === "string" && limpo(j)) return limpo(j);
    if (Array.isArray(j)) {
      const msgs = j.map((e) => e?.ErrorMessage).filter((m) => typeof m === "string" && m.trim());
      if (msgs.length) return limpo(msgs.join(" · "));
    } else if (j && typeof j === "object") {
      for (const k of ["Message", "message", "msg", "Msg", "mensagem", "Mensagem", "erro", "Erro"]) {
        if (typeof j[k] === "string" && limpo(j[k])) return limpo(j[k]);
      }
    }
  } else if (typeof txt === "string" && txt.trim()) {
    const titulo = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(txt);
    const texto = titulo
      ? titulo[1]
      : txt.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ");
    if (limpo(texto)) return limpo(texto);
  }
  const motivo = limpo(statusText ?? "");
  return MOTIVOS_GENERICOS.test(motivo) ? "" : motivo;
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

// Erros de comunicação com o ERP viram 502 com a mensagem — o admin precisa
// ver o motivo, não um "erro interno".
function erroDoErp(err) {
  if (err instanceof HttpError) return err;
  if (err?.name === "TimeoutError") {
    return new HttpError(502, "O beijaflor ERP demorou demais para responder.");
  }
  if (err instanceof BeijaflorWebError) return new HttpError(502, err.message);
  // fetch sem resposta (DNS, conexão recusada...).
  if (err instanceof TypeError && /fetch failed/i.test(err.message)) {
    return new HttpError(502, "Não foi possível conectar ao beijaflor ERP.");
  }
  return err; // erro nosso (banco etc.): segue pro errorHandler
}

// ── Relatórios ───────────────────────────────────────────────────────

const TELA_PRODUTOS_FISCAL = "/Relatorios/Listas/ProdutosFiscal";
// Assinatura OLE2 do .xls (BIFF8) que o relatório gera.
const ASSINATURA_XLS = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

// Redirecionamento numa tela: pro login é sessão caída (dá pra repetir);
// pra outro lugar, o usuário do ERP não tem acesso à tela.
async function redirecionamentoDaTela(res, nome) {
  await res.arrayBuffer().catch(() => {});
  const destino = res.headers.get("location") ?? "";
  if (/\/Site\/Entrar/i.test(destino)) throw new SessaoExpirada();
  throw new BeijaflorWebError(
    `O usuário do beijaflor ERP não conseguiu abrir o relatório ${nome}. Verifique se ele tem acesso a essa tela.`,
  );
}

// Relatório "Produtos - Dados Fiscais" (Relatórios › Listas) em .xls, com
// custo e venda de todos os produtos — o mesmo arquivo do "Exportar para
// Excel" da tela, que só envia o formulário da própria tela com
// tipoArquivo=xls e os filtros vazios. Só leitura no ERP.
async function baixarRelatorioProdutosFiscal(sessao) {
  const nome = "Produtos - Dados Fiscais";
  const tela = await req(sessao.cookies, TELA_PRODUTOS_FISCAL);
  if (tela.status >= 300 && tela.status < 400) await redirecionamentoDaTela(tela, nome);
  if (tela.status !== 200) {
    await tela.arrayBuffer().catch(() => {});
    throw new BeijaflorWebError(`A tela do relatório ${nome} retornou HTTP ${tela.status}.`);
  }
  const body = new URLSearchParams({
    __RequestVerificationToken: tokenDe(await tela.text()),
    tipoArquivo: "xls",
    GrupoDeProdutoCodigo: "",
    SubGrupoDeProdutoCodigo: "",
    CSOSN: "",
    NCMCodigo: "",
  });
  const res = await req(sessao.cookies, TELA_PRODUTOS_FISCAL, {
    method: "POST",
    body,
    timeoutMs: 120000,
    headers: { Referer: BASE_URL + TELA_PRODUTOS_FISCAL },
  });
  if (res.status >= 300 && res.status < 400) await redirecionamentoDaTela(res, nome);
  const arquivo = Buffer.from(await res.arrayBuffer());
  if (res.status !== 200 || !arquivo.subarray(0, 8).equals(ASSINATURA_XLS)) {
    throw new BeijaflorWebError(
      `O beijaflor ERP não devolveu o relatório ${nome} em Excel (HTTP ${res.status}, ${res.headers.get("content-type") ?? "sem tipo"}).`,
    );
  }
  return arquivo;
}

module.exports = {
  ajax,
  baixarRelatorioProdutosFiscal,
  comSessaoDaEmpresa,
  decodeHtml,
  erroDoErp,
  mensagemDeErro,
  BeijaflorWebError,
  SessaoExpirada,
};
