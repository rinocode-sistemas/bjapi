const { Router } = require("express");
const { z } = require("zod");
const prisma = require("../lib/prisma");
const { HttpError } = require("../lib/httpError");
const { asyncHandler } = require("../lib/asyncHandler");
const { requireEscopo } = require("../middleware/apiTokenAuth");
const { subirLogo, subirLogoThumb, removerLogo, removerLogoThumb } = require("../lib/s3");
const { gerarMiniaturaLogo } = require("../lib/miniaturaLogo");

// API externa — configurações básicas da loja, os mesmos dados da tela
// "Configurações da loja" do admin (gestor): nome, horários, contato,
// operação e aparência. Ficam de fora:
// - vendedor padrão / tabela de preço: são do beijaflor.
// A logo vem em base64 (data URL, igual ao painel) e a miniatura é gerada
// aqui no servidor (lib/miniaturaLogo.js).
// Montado dentro de apiExterna.routes.js, depois da autenticação por token.
const router = Router();

router.use("/configuracao", requireEscopo("loja:configurar"));

const HORA = /^([01]\d|2[0-3]):[0-5]\d$/;
const horaSchema = z.string().trim().regex(HORA, 'Use o formato "HH:MM", ex.: "08:00".');

// Dias úteis sempre abertos (de/até obrigatórios); sábado e domingo têm a
// chave "aberto" e só exigem horário quando abertos — mesmo formato que a
// tela do admin grava em Empresa.horarios.
const diasUteisSchema = z.object({ de: horaSchema, ate: horaSchema });
const fimDeSemanaSchema = z
  .object({ aberto: z.boolean(), de: horaSchema.optional(), ate: horaSchema.optional() })
  .refine((d) => !d.aberto || (d.de && d.ate), {
    message: 'Informe "de" e "ate" quando o dia estiver aberto.',
  });

const horariosSchema = z.object({
  diasUteis: diasUteisSchema,
  sabado: fimDeSemanaSchema.optional().default({ aberto: false }),
  domingo: fimDeSemanaSchema.optional().default({ aberto: false }),
});

const decimalSchema = z
  .union([z.number(), z.string().trim().regex(/^\d+(\.\d+)?$/, "Use um número decimal com ponto, ex.: 30.00")])
  .transform((v) => Number(v))
  .refine((v) => Number.isFinite(v) && v >= 0, "Não pode ser negativo.");

const telefoneSchema = z
  .string()
  .trim()
  .max(20)
  .refine((v) => v.replace(/\D/g, "").length >= 10, "Informe o telefone com DDD.");

// Mesmo formato/limite aceito pela tela do painel (routes/lojaConfig.routes.js).
const LOGO_DATA_URL = /^data:(image\/(?:png|jpe?g|webp|svg\+xml));base64,([a-zA-Z0-9+/=]+)$/;
const LOGO_TAMANHO_MAXIMO = 2 * 1024 * 1024;

const configuracaoSchema = z
  .object({
    nomeLoja: z.string().trim().min(1, "Informe o nome da loja.").max(120),
    horarios: horariosSchema,
    contatoEmail: z.string().trim().email("E-mail inválido.").nullable(),
    contatoTelefone: telefoneSchema.nullable(),
    contatoWhatsapp: telefoneSchema.nullable(),
    lojaFechada: z.boolean(),
    pedidoMinimo: decimalSchema.nullable(),
    permiteEntrega: z.boolean(),
    permiteRetirada: z.boolean(),
    corPrimaria: z
      .string()
      .trim()
      .regex(/^#[0-9A-Fa-f]{6}$/, "Use o formato #RRGGBB, ex.: #0B3EA8.")
      .nullable(),
    quantidadeMinima: decimalSchema
      .refine((v) => v > 0, "Deve ser maior que zero.")
      .nullable(),
    // data URL base64 (PNG, JPG, WEBP ou SVG, até 2MB); null remove a logo.
    logo: z
      .string()
      .regex(LOGO_DATA_URL, "Envie a logo como data URL base64: data:image/png;base64,... (PNG, JPG, WEBP ou SVG).")
      .nullable(),
  })
  .partial()
  .strict()
  .refine((d) => Object.keys(d).length > 0, "Envie ao menos um campo para alterar.");

function toConfiguracao(empresa) {
  return {
    nomeLoja: empresa.nomeLoja || empresa.nome,
    horarios: empresa.horarios ?? null,
    contatoEmail: empresa.contatoEmail,
    contatoTelefone: empresa.contatoTelefone,
    contatoWhatsapp: empresa.contatoWhatsapp,
    lojaFechada: empresa.lojaFechada,
    pedidoMinimo: empresa.pedidoMinimo?.toString() ?? null,
    permiteEntrega: empresa.permiteEntrega,
    permiteRetirada: empresa.permiteRetirada,
    corPrimaria: empresa.corPrimaria,
    quantidadeMinima: empresa.quantidadeMinima?.toString() ?? null,
    // ?v= muda a cada alteração — a key no S3 é fixa por empresa.
    logoUrl: empresa.logoUrl ? `${empresa.logoUrl}?v=${empresa.updatedAt.getTime()}` : null,
  };
}

router.get(
  "/configuracao",
  asyncHandler(async (req, res) => {
    const empresa = await prisma.empresa.findUnique({ where: { id: req.apiToken.empresaId } });
    res.json(toConfiguracao(empresa));
  }),
);

router.patch(
  "/configuracao",
  asyncHandler(async (req, res) => {
    const { logo, ...data } = configuracaoSchema.parse(req.body ?? {});
    const empresaId = req.apiToken.empresaId;
    const atual = await prisma.empresa.findUnique({ where: { id: empresaId } });

    // A loja precisa aceitar ao menos um jeito de o cliente receber o pedido.
    const entregaFinal = data.permiteEntrega ?? atual.permiteEntrega;
    const retiradaFinal = data.permiteRetirada ?? atual.permiteRetirada;
    if (!entregaFinal && !retiradaFinal) {
      throw new HttpError(400, "A loja precisa permitir entrega e/ou retirada.");
    }

    // Mesmo efeito de renomear pela tela: o nome passa a ser do lojista e o
    // superadmin deixa de espelhá-lo (ver Empresa.nomeLojaCustomizado).
    const nomeAtual = atual.nomeLoja || atual.nome;
    const travarNome = data.nomeLoja !== undefined && data.nomeLoja !== nomeAtual;

    if (logo === null) {
      await Promise.all([removerLogo(empresaId), removerLogoThumb(empresaId)]);
      data.logoUrl = null;
      data.logoThumbUrl = null;
    } else if (logo !== undefined) {
      const [, contentType, base64] = LOGO_DATA_URL.exec(logo);
      const buffer = Buffer.from(base64, "base64");
      if (buffer.length > LOGO_TAMANHO_MAXIMO) throw new HttpError(400, "A logo deve ter no máximo 2MB.");
      const miniatura = await gerarMiniaturaLogo(buffer, contentType);
      const [logoUrl, logoThumbUrl] = await Promise.all([
        subirLogo(empresaId, buffer, contentType),
        subirLogoThumb(empresaId, miniatura.buffer, miniatura.contentType),
      ]);
      data.logoUrl = logoUrl;
      data.logoThumbUrl = logoThumbUrl;
    }

    const empresa = await prisma.empresa.update({
      where: { id: empresaId },
      data: {
        ...data,
        ...(data.corPrimaria && { corPrimaria: data.corPrimaria.toUpperCase() }),
        ...(travarNome && { nomeLojaCustomizado: true }),
      },
    });
    res.json(toConfiguracao(empresa));
  }),
);

module.exports = router;
