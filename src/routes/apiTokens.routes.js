const { Router } = require("express");
const { z } = require("zod");
const prisma = require("../lib/prisma");
const { HttpError } = require("../lib/httpError");
const { asyncHandler } = require("../lib/asyncHandler");
const { authenticate, requireRole } = require("../middleware/auth");
const { gerarApiToken } = require("../lib/apiToken");
const { API_ESCOPOS, CODIGOS_ESCOPOS } = require("../lib/apiEscopos");
const { gerarSegredoWebhook, entregarWebhook, EVENTOS } = require("../lib/webhooks");

// Superadmin — gestão dos tokens de API externa de uma empresa. Montado em
// /api/empresas/:empresaId/tokens (mergeParams pra enxergar :empresaId).
const router = Router({ mergeParams: true });

router.use(authenticate, requireRole("SUPER"));

const escoposSchema = z
  .array(z.enum(CODIGOS_ESCOPOS))
  .min(1, "Selecione ao menos uma permissão.")
  .transform((lista) => [...new Set(lista)]);

// Só http(s) — URL definida pelo superadmin (confiável), mas evita
// esquemas como file:// ou javascript: por engano.
const webhookUrlSchema = z
  .string()
  .trim()
  .max(500)
  .url("URL inválida.")
  .refine((v) => /^https?:\/\//i.test(v), "Use uma URL http(s).");

const tokenCreateSchema = z.object({
  nome: z.string().trim().min(1, "Informe um nome para o token.").max(80),
  escopos: escoposSchema,
  // null/ausente = sem validade.
  expiraEm: z.coerce
    .date()
    .nullable()
    .optional()
    .refine((d) => d == null || d > new Date(), { message: "A validade precisa ser uma data futura." }),
  // Opcional — já nasce com webhook configurado (mesmo efeito de salvar a
  // URL depois, na linha do token).
  webhookUrl: webhookUrlSchema.nullable().optional(),
});

const tokenUpdateSchema = z.object({
  nome: z.string().trim().min(1).max(80).optional(),
  escopos: escoposSchema.optional(),
  // null remove o webhook.
  webhookUrl: webhookUrlSchema.nullable().optional(),
});

function toPublicToken(t) {
  const agora = new Date();
  return {
    id: t.id,
    nome: t.nome,
    prefixo: t.prefixo,
    escopos: t.escopos,
    expiraEm: t.expiraEm?.toISOString() ?? null,
    revogadoEm: t.revogadoEm?.toISOString() ?? null,
    ultimoUsoEm: t.ultimoUsoEm?.toISOString() ?? null,
    createdAt: t.createdAt.toISOString(),
    webhookUrl: t.webhookUrl ?? null,
    situacao: t.revogadoEm ? "REVOGADO" : t.expiraEm && t.expiraEm <= agora ? "EXPIRADO" : "ATIVO",
  };
}

async function garantirEmpresa(empresaId) {
  const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { id: true } });
  if (!empresa) throw new HttpError(404, "Empresa não encontrada.");
}

// Sempre por (id, empresaId) — nunca só pelo id, pra uma URL montada com a
// empresa errada não conseguir mexer em token de outra.
async function buscarToken(req) {
  const token = await prisma.apiToken.findFirst({
    where: { id: req.params.tokenId, empresaId: req.params.empresaId },
  });
  if (!token) throw new HttpError(404, "Token não encontrado.");
  return token;
}

router.get(
  "/escopos",
  asyncHandler(async (_req, res) => {
    res.json(API_ESCOPOS);
  }),
);

router.get(
  "/",
  asyncHandler(async (req, res) => {
    await garantirEmpresa(req.params.empresaId);
    const tokens = await prisma.apiToken.findMany({
      where: { empresaId: req.params.empresaId },
      orderBy: { createdAt: "desc" },
    });
    res.json(tokens.map(toPublicToken));
  }),
);

// Único momento em que o token bruto sai da API — depois disso só o hash
// existe no banco e não há como recuperá-lo (só gerar outro).
router.post(
  "/",
  asyncHandler(async (req, res) => {
    const data = tokenCreateSchema.parse(req.body);
    await garantirEmpresa(req.params.empresaId);

    const { token, hash, prefixo } = gerarApiToken();
    const webhook = data.webhookUrl ? gerarSegredoWebhook() : null;
    const criado = await prisma.apiToken.create({
      data: {
        empresaId: req.params.empresaId,
        nome: data.nome,
        escopos: data.escopos,
        expiraEm: data.expiraEm ?? null,
        tokenHash: hash,
        prefixo,
        ...(webhook && { webhookUrl: data.webhookUrl, webhookSegredoCifrado: webhook.cifrado }),
      },
    });

    // Token e segredo do webhook em claro: só nesta resposta.
    res.status(201).json({
      ...toPublicToken(criado),
      token,
      ...(webhook && { webhookSegredo: webhook.segredo }),
    });
  }),
);

router.patch(
  "/:tokenId",
  asyncHandler(async (req, res) => {
    const data = tokenUpdateSchema.parse(req.body);
    const atual = await buscarToken(req);
    if (atual.revogadoEm) throw new HttpError(400, "Token revogado não pode ser alterado.");

    // Primeira URL configurada gera o segredo de assinatura — devolvido em
    // claro só nesta resposta (depois, só regenerando).
    const novoSegredo =
      data.webhookUrl && !atual.webhookSegredoCifrado ? gerarSegredoWebhook() : null;

    const atualizado = await prisma.apiToken.update({
      where: { id: atual.id },
      data: {
        ...(data.nome !== undefined && { nome: data.nome }),
        ...(data.escopos !== undefined && { escopos: data.escopos }),
        ...(data.webhookUrl !== undefined && { webhookUrl: data.webhookUrl }),
        ...(novoSegredo && { webhookSegredoCifrado: novoSegredo.cifrado }),
      },
    });
    res.json({
      ...toPublicToken(atualizado),
      ...(novoSegredo && { webhookSegredo: novoSegredo.segredo }),
    });
  }),
);

// Revogar é definitivo (não existe "desrevogar") — o registro fica pra
// histórico, mas o token para de autenticar na hora.
router.post(
  "/:tokenId/revogar",
  asyncHandler(async (req, res) => {
    const atual = await buscarToken(req);
    const atualizado = atual.revogadoEm
      ? atual
      : await prisma.apiToken.update({ where: { id: atual.id }, data: { revogadoEm: new Date() } });
    res.json(toPublicToken(atualizado));
  }),
);

// Gera um novo segredo de assinatura do webhook (o anterior para de valer
// na hora) — devolvido em claro só nesta resposta.
router.post(
  "/:tokenId/webhook/segredo",
  asyncHandler(async (req, res) => {
    const atual = await buscarToken(req);
    if (atual.revogadoEm) throw new HttpError(400, "Token revogado não pode ser alterado.");
    if (!atual.webhookUrl) throw new HttpError(400, "Configure a URL do webhook antes.");
    const { segredo, cifrado } = gerarSegredoWebhook();
    const atualizado = await prisma.apiToken.update({
      where: { id: atual.id },
      data: { webhookSegredoCifrado: cifrado },
    });
    res.json({ ...toPublicToken(atualizado), webhookSegredo: segredo });
  }),
);

// Dispara um evento "teste" pra URL configurada e espera o resultado da
// tentativa (passa pela mesma fila/assinatura de um evento real).
router.post(
  "/:tokenId/webhook/teste",
  asyncHandler(async (req, res) => {
    const atual = await buscarToken(req);
    if (atual.revogadoEm) throw new HttpError(400, "Token revogado.");
    if (!atual.webhookUrl || !atual.webhookSegredoCifrado) {
      throw new HttpError(400, "Configure a URL do webhook antes.");
    }
    const entrega = await prisma.webhookEntrega.create({
      data: {
        apiTokenId: atual.id,
        evento: EVENTOS.TESTE,
        payload: { mensagem: "Evento de teste enviado pelo administrador da plataforma." },
      },
    });
    const resultado = (await entregarWebhook(entrega.id)) ?? entrega;
    res.json(toPublicEntrega(resultado));
  }),
);

function toPublicEntrega(e) {
  return {
    id: e.id,
    evento: e.evento,
    status: e.status,
    tentativas: e.tentativas,
    ultimoStatusHttp: e.ultimoStatusHttp,
    ultimoErro: e.ultimoErro,
    proximaTentativaEm: e.status === "PENDENTE" ? e.proximaTentativaEm.toISOString() : null,
    entregueEm: e.entregueEm?.toISOString() ?? null,
    createdAt: e.createdAt.toISOString(),
  };
}

// Últimas entregas do webhook do token — pra diagnosticar integração.
router.get(
  "/:tokenId/webhook/entregas",
  asyncHandler(async (req, res) => {
    const atual = await buscarToken(req);
    const entregas = await prisma.webhookEntrega.findMany({
      where: { apiTokenId: atual.id },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
    res.json(entregas.map(toPublicEntrega));
  }),
);

module.exports = router;
