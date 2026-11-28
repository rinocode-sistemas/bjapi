const prisma = require("../lib/prisma");
const { HttpError } = require("../lib/httpError");
const { hashApiToken, pareceApiToken } = require("../lib/apiToken");

// ultimoUsoEm não precisa de precisão de segundo — grava no máximo uma vez
// por minuto por token pra não transformar toda leitura do ERP num UPDATE.
const INTERVALO_ULTIMO_USO_MS = 60 * 1000;

// Autenticação da API externa (/api/v1) — independente do JWT de sessão do
// painel: aqui o Bearer é um ApiToken gerado no superadmin, que dá acesso a
// UMA empresa (req.apiToken.empresaId) dentro dos escopos dele.
async function authenticateApiToken(req, _res, next) {
  try {
    const header = req.headers.authorization || "";
    const [scheme, token] = header.split(" ");

    if (scheme !== "Bearer" || !token) {
      throw new HttpError(
        401,
        'Token de API não informado. Envie o header "Authorization: Bearer <seu token bjk_...>".',
      );
    }
    if (!pareceApiToken(token)) {
      throw new HttpError(401, 'Token de API inválido — o token deve começar com "bjk_".');
    }

    const registro = await prisma.apiToken.findUnique({
      where: { tokenHash: hashApiToken(token) },
      include: { empresa: { select: { ativo: true } } },
    });

    if (!registro || registro.revogadoEm) {
      throw new HttpError(401, "Token de API inválido.");
    }
    if (registro.expiraEm && registro.expiraEm <= new Date()) {
      throw new HttpError(401, "Token de API expirado.");
    }
    if (!registro.empresa.ativo) {
      throw new HttpError(403, "Empresa inativa.");
    }

    // Com await (não fire-and-forget): na Vercel a função pode ser
    // congelada logo após a resposta e o UPDATE se perderia.
    if (!registro.ultimoUsoEm || Date.now() - registro.ultimoUsoEm.getTime() > INTERVALO_ULTIMO_USO_MS) {
      await prisma.apiToken
        .update({ where: { id: registro.id }, data: { ultimoUsoEm: new Date() } })
        .catch(() => {});
    }

    req.apiToken = {
      id: registro.id,
      empresaId: registro.empresaId,
      escopos: registro.escopos,
    };
    next();
  } catch (err) {
    next(err);
  }
}

function requireEscopo(escopo) {
  return (req, _res, next) => {
    if (!req.apiToken?.escopos.includes(escopo)) {
      return next(new HttpError(403, `Este token não tem a permissão "${escopo}".`));
    }
    next();
  };
}

module.exports = { authenticateApiToken, requireEscopo };
