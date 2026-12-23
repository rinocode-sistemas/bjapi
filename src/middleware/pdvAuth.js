const { verificarTokenPdv } = require("../lib/pdvToken");
const { HttpError } = require("../lib/httpError");

// Rotas /api/pdv (menos o login): exige a sessão emitida em POST /api/pdv/login.
function authenticatePdv(req, _res, next) {
  const [scheme, token] = (req.headers.authorization || "").split(" ");
  if (scheme !== "Bearer" || !token) {
    return next(new HttpError(401, "Sessão do PDV não informada."));
  }
  try {
    const { empresaId } = verificarTokenPdv(token);
    req.pdv = { empresaId };
    next();
  } catch {
    next(new HttpError(401, "Sessão do PDV inválida ou expirada. Entre de novo."));
  }
}

module.exports = { authenticatePdv };
