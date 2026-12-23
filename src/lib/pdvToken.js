const crypto = require("crypto");
const jwt = require("jsonwebtoken");

// Sessão do PDV (Frente de Caixa BF): emitida em POST /api/pdv/login depois
// que o beijaflor ERP confirma login e senha do operador. Assinada com um
// segredo DERIVADO do JWT_SECRET, e não com ele: o `authenticate` do painel
// só confere a assinatura, então um token do PDV assinado com o mesmo
// segredo abriria as rotas do painel (e o contrário). A senha nunca entra
// no token nem é guardada — o PDV manda uma vez, no login.
const AUDIENCIA = "pdv";
const VALIDADE = "12h"; // um turno de caixa

function segredo() {
  const base = process.env.JWT_SECRET;
  if (!base) {
    throw new Error("JWT_SECRET não configurado no .env");
  }
  return crypto.createHmac("sha256", base).update("bjapi:pdv").digest();
}

function assinarTokenPdv(empresaId) {
  const token = jwt.sign({ empresaId }, segredo(), { audience: AUDIENCIA, expiresIn: VALIDADE });
  const { exp } = jwt.decode(token);
  return { token, expiraEm: new Date(exp * 1000) };
}

function verificarTokenPdv(token) {
  return jwt.verify(token, segredo(), { audience: AUDIENCIA });
}

module.exports = { assinarTokenPdv, verificarTokenPdv };
