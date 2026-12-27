const { Router } = require("express");
const { z } = require("zod");
const prisma = require("../lib/prisma");
const { encrypt } = require("../lib/crypto");
const { HttpError } = require("../lib/httpError");
const { asyncHandler } = require("../lib/asyncHandler");
const { GATEWAYS, buscarGateway, credencialDe } = require("../lib/gateways");
const { authenticate, requireRole } = require("../middleware/auth");

// Gateways de pagamento da loja (admin → Gateway de pagamento): a conta que
// recebe e as formas de pagamento que geram o QR Code do Pix na venda. O que é
// de cada gateway (credencial, opções, chamadas) fica em lib/gateways.
const router = Router();

router.use(authenticate, requireRole("ADM"));

// Só para as lojas liberadas no superadmin.
router.use(
  asyncHandler(async (req, _res, next) => {
    const empresa = await prisma.empresa.findUnique({
      where: { id: req.auth.empresaId },
      select: { acessoGatewayPagamento: true },
    });
    if (!empresa?.acessoGatewayPagamento) {
      throw new HttpError(
        403,
        "O gateway de pagamento não está liberado para esta loja.",
        "gateway_nao_liberado",
      );
    }
    next();
  }),
);

const COM_FORMAS = { formasPagamento: { select: { codigo: true }, orderBy: { nome: "asc" } } };

function gatewayDaRota(req) {
  const gateway = buscarGateway(req.params.gateway);
  if (!gateway) throw new HttpError(404, "Gateway de pagamento não encontrado.");
  return gateway;
}

function chaveDe(req, gateway) {
  return { empresaId_gateway: { empresaId: req.auth.empresaId, gateway: gateway.id } };
}

// Erro de regra no formato do zod, para a tela mostrar no campo certo.
function erroDeCampo(path, message) {
  return new z.ZodError([{ code: "custom", path, message }]);
}

function toPublicGateway(gateway, salvo) {
  const credencial = credencialDe(salvo);
  return {
    id: gateway.id,
    configurado: Boolean(salvo),
    ativo: salvo?.ativo ?? false,
    // Só o final: a credencial inteira nunca volta para a tela.
    credencialFinal: credencial ? gateway.finalDaCredencial(credencial) : null,
    conta: salvo?.conta ?? null,
    config: salvo?.config ?? null,
    formasPagamento: salvo?.formasPagamento.map((f) => f.codigo) ?? [],
  };
}

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const salvos = await prisma.gatewayPagamento.findMany({
      where: { empresaId: req.auth.empresaId },
      include: COM_FORMAS,
    });
    res.json(
      GATEWAYS.map((gateway) =>
        toPublicGateway(gateway, salvos.find((s) => s.gateway === gateway.id)),
      ),
    );
  }),
);

function salvarSchema(gateway) {
  return z
    .object({
      ativo: z.boolean(),
      // Ausente = mantém a credencial salva.
      credencial: gateway.credencialSchema.optional(),
      config: gateway.configSchema,
      formasPagamento: z.array(z.string()).max(500),
      // Das formas escolhidas, as que a tela mostrou como de outro gateway: passam para este.
      trazerDeOutro: z.array(z.string()).max(500).default([]),
    })
    .refine((d) => !d.ativo || d.formasPagamento.length > 0, {
      path: ["formasPagamento"],
      message: "Escolha pelo menos uma forma de pagamento.",
    });
}

async function conferirFormas(empresaId, gateway, codigos, trazerDeOutro) {
  const formas = await prisma.formaPagamento.findMany({
    where: { empresaId, codigo: { in: codigos } },
    select: { codigo: true, nome: true, gatewayPagamento: { select: { gateway: true } } },
  });
  if (formas.length !== codigos.length) {
    throw erroDeCampo(
      ["formasPagamento"],
      "Uma das formas de pagamento não existe mais. Recarregue a página.",
    );
  }
  const deOutro = formas.find(
    (f) =>
      f.gatewayPagamento &&
      f.gatewayPagamento.gateway !== gateway.id &&
      !trazerDeOutro.includes(f.codigo),
  );
  if (deOutro) {
    const outro = deOutro.gatewayPagamento.gateway;
    throw erroDeCampo(
      ["formasPagamento"],
      `${deOutro.nome.trim()} já gera a cobrança pelo ${buscarGateway(outro)?.nome ?? outro}.`,
    );
  }
}

router.put(
  "/:gateway",
  asyncHandler(async (req, res) => {
    const gateway = gatewayDaRota(req);
    const { ativo, credencial, config, formasPagamento, trazerDeOutro } = salvarSchema(
      gateway,
    ).parse(req.body);
    const { empresaId } = req.auth;
    const codigos = [...new Set(formasPagamento)];

    const atual = await prisma.gatewayPagamento.findUnique({ where: chaveDe(req, gateway) });
    if (!credencial && !credencialDe(atual)) {
      throw erroDeCampo(["credencial"], "Informe a credencial do gateway.");
    }
    await conferirFormas(empresaId, gateway, codigos, trazerDeOutro);

    // Credencial nova só é gravada depois que o gateway a aceita.
    const conta = credencial ? await gateway.conferirCredencial(credencial) : atual.conta;
    const [erro] = Object.entries(gateway.conferirConfig(config, conta));
    if (erro) throw erroDeCampo(["config", erro[0]], erro[1]);

    const dados = {
      ativo,
      config,
      conta,
      credencialCifrada: credencial
        ? encrypt(JSON.stringify(credencial))
        : atual.credencialCifrada,
    };
    const formas = codigos.map((codigo) => ({ empresaId_codigo: { empresaId, codigo } }));
    const salvo = await prisma.gatewayPagamento.upsert({
      where: chaveDe(req, gateway),
      create: { ...dados, empresaId, gateway: gateway.id, formasPagamento: { connect: formas } },
      update: { ...dados, formasPagamento: { set: formas } },
      include: COM_FORMAS,
    });
    res.json(toPublicGateway(gateway, salvo));
  }),
);

// Confere a credencial digitada (ou a salva) no gateway, sem gravar nada.
router.post(
  "/:gateway/testar",
  asyncHandler(async (req, res) => {
    const gateway = gatewayDaRota(req);
    const { credencial } = z
      .object({ credencial: gateway.credencialSchema.optional() })
      .parse(req.body);
    const usada =
      credencial ??
      credencialDe(await prisma.gatewayPagamento.findUnique({ where: chaveDe(req, gateway) }));
    if (!usada) throw erroDeCampo(["credencial"], "Informe a credencial do gateway.");

    res.json({ conta: await gateway.conferirCredencial(usada) });
  }),
);

// O certificado público (.pem) de dentro do arquivo A1, para o lojista cadastrar
// no portal do banco antes de ter o resto da credencial. Nada é gravado.
router.post(
  "/:gateway/certificado",
  asyncHandler(async (req, res) => {
    const { certificadoSchema } = gatewayDaRota(req);
    if (!certificadoSchema) throw new HttpError(404, "Este gateway não usa certificado.");
    const { publico, titular, validoAte } = certificadoSchema.parse(req.body);
    res.json({ pem: publico, titular, validoAte });
  }),
);

// Apaga a credencial e solta as formas de pagamento (elas voltam ao normal).
router.delete(
  "/:gateway",
  asyncHandler(async (req, res) => {
    const gateway = gatewayDaRota(req);
    await prisma.gatewayPagamento.deleteMany({
      where: { empresaId: req.auth.empresaId, gateway: gateway.id },
    });
    res.status(204).end();
  }),
);

module.exports = router;
