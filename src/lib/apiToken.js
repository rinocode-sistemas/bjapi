const crypto = require("crypto");

const PREFIXO_TOKEN = "bjk_";
// "bjk_" + 8 caracteres — suficiente pra distinguir tokens na listagem sem
// revelar uma parte relevante do segredo (os outros 35 caracteres).
const TAMANHO_PREFIXO_VISIVEL = PREFIXO_TOKEN.length + 8;

function hashApiToken(token) {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

// 32 bytes aleatórios (256 bits) em base64url — o prefixo fixo "bjk_" deixa
// o token reconhecível em logs/scanners de segredo e permite rejeitar cedo
// um JWT de sessão mandado por engano na API externa.
function gerarApiToken() {
  const token = PREFIXO_TOKEN + crypto.randomBytes(32).toString("base64url");
  return {
    token,
    hash: hashApiToken(token),
    prefixo: token.slice(0, TAMANHO_PREFIXO_VISIVEL),
  };
}

function pareceApiToken(valor) {
  return typeof valor === "string" && valor.startsWith(PREFIXO_TOKEN);
}

module.exports = { gerarApiToken, hashApiToken, pareceApiToken };
