const { Router } = require("express");
const { z } = require("zod");
const { Prisma } = require("@prisma/client");
const prisma = require("../lib/prisma");
const { HttpError } = require("../lib/httpError");
const { asyncHandler } = require("../lib/asyncHandler");
const { authenticate, requireRole } = require("../middleware/auth");

// Modelos de etiqueta de produto (admin → Modelos de etiqueta), portados do
// RinoErp: a folha, a etiqueta, o espaçamento e as margens, em mm, e os campos
// posicionados na etiqueta. A tela calcula colunas e linhas por folha e monta
// o PDF; aqui só se confere que a etiqueta cabe na folha e que os campos
// ficam dentro dela.
//
// As mesmas rotas atendem o admin (fim deste arquivo) e o PDV
// (/api/pdv/etiquetas-modelos, em pdv.routes.js): quem as monta confere a
// sessão antes e deixa a loja em `req.empresaId`.
const rotasDeModelos = Router();

const CAMPOS = [
  "sku",
  "barra",
  "barraSemNumero",
  "unidade",
  "descricao",
  // Preço de venda normal (varejo).
  "preco",
  // Preço na tabela de preço padrão da loja (ex.: atacado); fora da tabela, em branco.
  "precoTabela",
  // Antigo "preço no cartão" (preço + acréscimo): a tela o converte em
  // precoTabela; segue aceito só para não recusar modelo gravado antes.
  "precoCartao",
  // Preço promocional do produto (+ acréscimo opcional); sem promoção, em branco.
  "promocao",
  "label1",
  "label2",
  "label3",
  "label4",
  // Quantidade de atacado do produto ("A PARTIR DE {N} UNIDADES").
  "multiplo",
  "logo",
  // Imagem escolhida no modelo (guardada no próprio campo, já reduzida pela tela).
  "imagem",
  // Retângulo preto (desenhado antes dos outros campos), para texto branco por cima.
  "fundo",
];

// Os 4 modelos prontos (os mesmos do RinoErp), criados na primeira listagem
// de cada loja.
const MODELOS_PADRAO = [
  {
    descricao: "14 etiquetas por folha A4 (99,1 mm x 38,1 mm)",
    folhaLargura: 210,
    folhaAltura: 297,
    etiquetaLargura: 99.1,
    etiquetaAltura: 38.1,
    espacoHorizontal: 2.5,
    espacoVertical: 0,
    margemSuperior: 15.15,
    margemEsquerda: 4.65,
    campos: [
      { campo: "sku", x: 2, y: 2.5, largura: 95.1, fonte: 12, estilo: "negrito", alinhamento: "centro" },
      { campo: "descricao", x: 2, y: 7.5, largura: 95.1, altura: 8, fonte: 9, estilo: "negrito", alinhamento: "centro" },
      { campo: "barra", x: 19.55, y: 16, largura: 60, altura: 11, fonte: 7, estilo: "normal", alinhamento: "centro" },
      { campo: "preco", x: 2, y: 30, largura: 95.1, fonte: 13, estilo: "negrito", alinhamento: "centro" },
    ],
  },
  {
    descricao: "21 etiquetas por folha A4 (63,5 mm x 38,1 mm)",
    folhaLargura: 210,
    folhaAltura: 297,
    etiquetaLargura: 63.5,
    etiquetaAltura: 38.1,
    espacoHorizontal: 2.5,
    espacoVertical: 0,
    margemSuperior: 15.15,
    margemEsquerda: 7.2,
    campos: [
      { campo: "sku", x: 2, y: 2.5, largura: 59.5, fonte: 12, estilo: "negrito", alinhamento: "centro" },
      { campo: "descricao", x: 2, y: 7.5, largura: 59.5, altura: 8, fonte: 9, estilo: "negrito", alinhamento: "centro" },
      { campo: "barra", x: 8.75, y: 16, largura: 46, altura: 11, fonte: 7, estilo: "normal", alinhamento: "centro" },
      { campo: "preco", x: 2, y: 30, largura: 59.5, fonte: 13, estilo: "negrito", alinhamento: "centro" },
    ],
  },
  {
    descricao: "Gôndola em rolo, 1 coluna (100 mm x 30 mm)",
    folhaLargura: 100,
    folhaAltura: 30,
    etiquetaLargura: 100,
    etiquetaAltura: 30,
    espacoHorizontal: 0,
    espacoVertical: 0,
    margemSuperior: 0,
    margemEsquerda: 0,
    campos: [
      { campo: "descricao", x: 3, y: 2, largura: 94, altura: 8, fonte: 9, estilo: "negrito", alinhamento: "esquerda" },
      { campo: "barra", x: 3, y: 11, largura: 44, altura: 16, fonte: 7, estilo: "normal", alinhamento: "centro" },
      { campo: "preco", x: 50, y: 13, largura: 47, fonte: 30, estilo: "negrito", alinhamento: "direita" },
    ],
  },
  {
    descricao: "Rolo 3 colunas (33 mm x 22 mm)",
    folhaLargura: 110,
    folhaAltura: 22,
    etiquetaLargura: 33,
    etiquetaAltura: 22,
    espacoHorizontal: 3,
    espacoVertical: 0,
    margemSuperior: 0,
    margemEsquerda: 2.5,
    campos: [
      { campo: "descricao", x: 1.5, y: 1, largura: 30, altura: 5.5, fonte: 6, estilo: "negrito", alinhamento: "centro" },
      { campo: "barra", x: 3, y: 6.8, largura: 27, altura: 9.5, fonte: 6, estilo: "normal", alinhamento: "centro" },
      { campo: "preco", x: 1.5, y: 16.8, largura: 30, fonte: 10, estilo: "negrito", alinhamento: "centro" },
    ],
  },
];

// Medida em mm, guardada com 2 casas.
const duasCasas = (n) => Math.round(n * 100) / 100;
const zMm = (rotulo, min = 0) =>
  z
    .number({ error: `${rotulo} inválida.` })
    .min(min, `${rotulo} inválida.`)
    .max(2000, `${rotulo} inválida.`)
    .transform(duasCasas);

// Uma etiqueta pode ter o mesmo campo mais de uma vez (ex.: duas descrições).
const MAX_CAMPOS = 60;
// Imagens dos campos "Imagem" (data URL): cada uma e todas juntas no modelo.
const IMAGEM_TAMANHO_MAXIMO = 420_000;
const IMAGENS_TOTAL_MAXIMO = 2_000_000;

const zCampo = z.object({
  // Identifica o campo no modelo (a tela gera; modelo antigo vem sem).
  id: z.string().trim().min(1).max(40).optional(),
  campo: z.enum(CAMPOS, { error: "Campo de etiqueta inválido." }),
  x: zMm("Posição do campo"),
  y: zMm("Posição do campo"),
  largura: zMm("Largura do campo", 0.5),
  altura: zMm("Altura do campo", 0.5).optional(),
  fonte: z.number().min(4, "Fonte de 4 a 150 pt.").max(150, "Fonte de 4 a 150 pt."),
  estilo: z.enum(["normal", "negrito", "italico"]),
  alinhamento: z.enum(["esquerda", "centro", "direita"]),
  // Texto livre: pode ter quebras de linha.
  texto: z.string().trim().max(200, "Texto livre com até 200 caracteres.").optional(),
  // Quantidade de atacado: o texto do produto sem ela (vazio = em branco).
  textoSemMultiplo: z.string().trim().max(200, "Texto com até 200 caracteres.").optional(),
  // Código de barras: EAN-13/EAN-8 (o código de produto) ou Code 128.
  tipoBarra: z.enum(["ean", "code128"]).optional(),
  // Preço promocional: o acréscimo sobre ele.
  acrescimo: z
    .number({ error: "Acréscimo inválido." })
    .min(0, "Acréscimo inválido.")
    .max(99999, "Acréscimo inválido.")
    .transform(duasCasas)
    .optional(),
  acrescimoTipo: z.enum(["valor", "percentual"]).optional(),
  // Cor do texto (branco = sobre o fundo preto); sem valor, preto.
  cor: z.enum(["preto", "branco"]).optional(),
  // Preços: fonte do "R$" e a posição dele (topo, meio ou base dos números).
  moedaFonte: z.number().min(4, "Fonte de 4 a 150 pt.").max(150, "Fonte de 4 a 150 pt.").optional(),
  moedaPosicao: z.enum(["superior", "centro", "inferior"]).optional(),
  // Imagem: data URL PNG/JPEG (a tela reduz a até 600 px e ~400 KB) e a proporção (largura / altura).
  imagem: z
    .string()
    .max(IMAGEM_TAMANHO_MAXIMO, "Imagem grande demais: use uma menor.")
    .regex(/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/, "Imagem inválida.")
    .optional(),
  imagemProporcao: z.number().positive().max(100).optional(),
  // Preços: vezes a quantidade de atacado do produto (o preço da quantidade toda).
  multiplicar: z.boolean().optional(),
  // Textos: caixa do campo com fundo preto (texto branco) e/ou contorno.
  fundo: z.enum(["preto"]).optional(),
  borda: z.enum(["fina", "grossa"]).optional(),
});

const modeloSchema = z
  .object({
    descricao: z.string().trim().min(1, "Informe a descrição do modelo.").max(80, "Descrição com até 80 caracteres."),
    folhaLargura: zMm("Largura da folha", 10),
    folhaAltura: zMm("Altura da folha", 10),
    etiquetaLargura: zMm("Largura da etiqueta", 5),
    etiquetaAltura: zMm("Altura da etiqueta", 5),
    espacoHorizontal: zMm("Espaçamento").default(0),
    espacoVertical: zMm("Espaçamento").default(0),
    margemSuperior: zMm("Margem").default(0),
    margemEsquerda: zMm("Margem").default(0),
    campos: z
      .array(zCampo)
      .min(1, "Adicione ao menos um campo à etiqueta.")
      .max(MAX_CAMPOS, `A etiqueta pode ter até ${MAX_CAMPOS} campos.`),
    ativo: z.boolean().default(true),
  })
  .superRefine((m, ctx) => {
    if (m.margemEsquerda + m.etiquetaLargura > m.folhaLargura + 0.01) {
      ctx.addIssue({
        code: "custom",
        path: ["etiquetaLargura"],
        message: "A etiqueta (com a margem esquerda) não cabe na largura da folha.",
      });
    }
    if (m.margemSuperior + m.etiquetaAltura > m.folhaAltura + 0.01) {
      ctx.addIssue({
        code: "custom",
        path: ["etiquetaAltura"],
        message: "A etiqueta (com a margem superior) não cabe na altura da folha.",
      });
    }
    const imagens = m.campos.reduce((s, c) => s + (c.imagem?.length ?? 0), 0);
    if (imagens > IMAGENS_TOTAL_MAXIMO) {
      ctx.addIssue({
        code: "custom",
        path: ["campos"],
        message: "Imagens demais no modelo: remova alguma ou use imagens menores.",
      });
    }
    const ids = m.campos.map((c) => c.id).filter(Boolean);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: "custom", path: ["campos"], message: "Campo com identificação repetida." });
    }
    if (m.campos.some((c) => c.x > m.etiquetaLargura || c.y > m.etiquetaAltura)) {
      ctx.addIssue({
        code: "custom",
        path: ["campos"],
        message: "Há campo fora da etiqueta: arraste-o para dentro dela.",
      });
    }
  });

function toPublicModelo(m) {
  return {
    id: m.id,
    descricao: m.descricao,
    folhaLargura: m.folhaLargura,
    folhaAltura: m.folhaAltura,
    etiquetaLargura: m.etiquetaLargura,
    etiquetaAltura: m.etiquetaAltura,
    espacoHorizontal: m.espacoHorizontal,
    espacoVertical: m.espacoVertical,
    margemSuperior: m.margemSuperior,
    margemEsquerda: m.margemEsquerda,
    campos: Array.isArray(m.campos) ? m.campos : [],
    ativo: m.ativo,
  };
}

// Uma vez por loja; skipDuplicates cobre duas listagens simultâneas.
async function garantirModelosPadrao(empresaId) {
  const empresa = await prisma.empresa.findUnique({
    where: { id: empresaId },
    select: { modelosEtiquetaCriados: true },
  });
  if (!empresa || empresa.modelosEtiquetaCriados) return;
  await prisma.$transaction([
    prisma.modeloEtiqueta.createMany({
      data: MODELOS_PADRAO.map((m) => ({ ...m, empresaId })),
      skipDuplicates: true,
    }),
    prisma.empresa.update({ where: { id: empresaId }, data: { modelosEtiquetaCriados: true } }),
  ]);
}

// Descrição repetida (sem diferenciar maiúsculas) na mesma loja.
async function conferirDescricao(empresaId, descricao, id) {
  const repetido = await prisma.modeloEtiqueta.findFirst({
    where: {
      empresaId,
      descricao: { equals: descricao, mode: "insensitive" },
      ...(id ? { NOT: { id } } : {}),
    },
    select: { id: true },
  });
  if (repetido) throw new HttpError(409, "Já existe um modelo de etiqueta com esta descrição.");
}

// O `codigo` separa este 404 do de rota inexistente: o PDV trata os dois de
// jeitos diferentes.
const modeloInexistente = () =>
  new HttpError(404, "Modelo de etiqueta não encontrado.", "modelo_inexistente");

async function withMensagemDeConflito(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new HttpError(409, "Já existe um modelo de etiqueta com esta descrição.");
    }
    throw err;
  }
}

rotasDeModelos.get(
  "/",
  asyncHandler(async (req, res) => {
    await garantirModelosPadrao(req.empresaId);
    const modelos = await prisma.modeloEtiqueta.findMany({ where: { empresaId: req.empresaId } });
    modelos.sort((a, b) => a.descricao.localeCompare(b.descricao, "pt-BR", { sensitivity: "base" }));
    res.json(modelos.map(toPublicModelo));
  }),
);

// Logo da loja em data URL, para o campo "Logo" da etiqueta: o PDF é montado
// no navegador e precisa dos bytes da imagem — buscar direto do S3 lá
// esbarraria no CORS do bucket.
const LOGO_TAMANHO_MAXIMO = 3 * 1024 * 1024;
rotasDeModelos.get(
  "/logo",
  asyncHandler(async (req, res) => {
    const empresa = await prisma.empresa.findUnique({
      where: { id: req.empresaId },
      select: { logoUrl: true },
    });
    if (!empresa?.logoUrl) return res.json({ imagem: null });

    let resposta;
    try {
      resposta = await fetch(empresa.logoUrl, { signal: AbortSignal.timeout(10_000) });
    } catch {
      throw new HttpError(502, "Não foi possível carregar a logo da loja.");
    }
    const tipo = (resposta.headers.get("content-type") || "").split(";")[0].trim();
    if (!resposta.ok || !tipo.startsWith("image/")) {
      throw new HttpError(502, "Não foi possível carregar a logo da loja.");
    }
    const bytes = Buffer.from(await resposta.arrayBuffer());
    if (bytes.length > LOGO_TAMANHO_MAXIMO) {
      throw new HttpError(422, "A logo da loja é grande demais para a etiqueta (máximo de 3 MB).");
    }
    res.json({ imagem: `data:${tipo};base64,${bytes.toString("base64")}` });
  }),
);

rotasDeModelos.post(
  "/",
  asyncHandler(async (req, res) => {
    const data = modeloSchema.parse(req.body);
    await conferirDescricao(req.empresaId, data.descricao);
    const modelo = await withMensagemDeConflito(() =>
      prisma.modeloEtiqueta.create({ data: { ...data, empresaId: req.empresaId } }),
    );
    res.status(201).json(toPublicModelo(modelo));
  }),
);

rotasDeModelos.put(
  "/:id",
  asyncHandler(async (req, res) => {
    const data = modeloSchema.parse(req.body);
    const atual = await prisma.modeloEtiqueta.findFirst({
      where: { id: req.params.id, empresaId: req.empresaId },
      select: { id: true },
    });
    if (!atual) throw modeloInexistente();
    await conferirDescricao(req.empresaId, data.descricao, atual.id);
    const modelo = await withMensagemDeConflito(() =>
      prisma.modeloEtiqueta.update({ where: { id: atual.id }, data }),
    );
    res.json(toPublicModelo(modelo));
  }),
);

rotasDeModelos.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    const atual = await prisma.modeloEtiqueta.findFirst({
      where: { id: req.params.id, empresaId: req.empresaId },
      select: { id: true },
    });
    if (!atual) throw modeloInexistente();
    await prisma.modeloEtiqueta.delete({ where: { id: atual.id } });
    res.status(204).end();
  }),
);

// Admin da loja.
const router = Router();
router.use(
  authenticate,
  requireRole("ADM"),
  (req, _res, next) => {
    req.empresaId = req.auth.empresaId;
    next();
  },
  rotasDeModelos,
);

module.exports = router;
module.exports.rotasDeModelos = rotasDeModelos;
