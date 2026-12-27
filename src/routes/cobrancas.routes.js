const { Router } = require("express");
const { z } = require("zod");
const prisma = require("../lib/prisma");
const { HttpError } = require("../lib/httpError");
const { asyncHandler } = require("../lib/asyncHandler");
const {
  formasComCobranca,
  criarCobranca,
  consultarCobranca,
  cancelarCobranca,
} = require("../lib/cobrancas");

// Cobranças do gateway de pagamento na venda (o QR Code do Pix), montadas em
// /api/pdv/cobrancas depois de carregarLoja, que deixa a loja em req.empresa.
const router = Router();

function toPublicCobranca(cobranca) {
  return {
    id: cobranca.id,
    gateway: cobranca.gateway,
    // Número da cobrança no gateway: por ele a loja acha o Pix no aplicativo.
    idExterno: cobranca.idExterno,
    situacao: cobranca.situacao,
    valor: Number(cobranca.valor),
    copiaCola: cobranca.copiaCola,
    expiraEm: cobranca.expiraEm,
    pagaEm: cobranca.pagaEm,
    // Identificação do Pix no Banco Central, para o comprovante; null até ele ser pago.
    transacao: cobranca.pagamento?.transacao ?? null,
  };
}

const cobrancaDaRota = asyncHandler(async (req, _res, next) => {
  const cobranca = await prisma.cobrancaGateway.findFirst({
    where: { id: req.params.id, empresaId: req.empresa.id },
  });
  if (!cobranca) throw new HttpError(404, "Cobrança não encontrada.", "cobranca_nao_encontrada");
  req.cobranca = cobranca;
  next();
});

router.get(
  "/formas",
  asyncHandler(async (req, res) => {
    res.json(await formasComCobranca(req.empresa));
  }),
);

const novaSchema = z.object({
  id: z.uuid(),
  formaPagamento: z.string().min(1).max(50),
  valor: z.number().positive().max(9999999).multipleOf(0.01),
  referencia: z.string().trim().max(60).optional(),
});

router.post(
  "/",
  asyncHandler(async (req, res) => {
    const nova = novaSchema.parse(req.body);
    res.status(201).json(toPublicCobranca(await criarCobranca(req.empresa, nova)));
  }),
);

router.get(
  "/:id",
  cobrancaDaRota,
  asyncHandler(async (req, res) => {
    res.json(toPublicCobranca(await consultarCobranca(req.cobranca)));
  }),
);

router.post(
  "/:id/cancelar",
  cobrancaDaRota,
  asyncHandler(async (req, res) => {
    res.json(toPublicCobranca(await cancelarCobranca(req.cobranca)));
  }),
);

module.exports = router;
