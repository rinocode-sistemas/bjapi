const { Router } = require("express");
const { z } = require("zod");
const { Prisma } = require("@prisma/client");
const prisma = require("../lib/prisma");
const { HttpError } = require("../lib/httpError");
const { asyncHandler } = require("../lib/asyncHandler");
const { authenticate, requireRole } = require("../middleware/auth");
const { compararGrupos } = require("../lib/ordemGrupos");

const router = Router();

router.use(authenticate, requireRole("ADM"));

// Lista os grupos (categorias) distintos entre os produtos sincronizados
// dessa empresa, com a disponibilidade configurada pelo admin. Um grupo que
// ainda não tem linha em GrupoProduto (nunca foi visitado nessa tela) é
// materializado aqui mesmo, sempre disponível por padrão — mesma lógica do
// DEFAULT true no banco pra Produto.usaNoSite.
router.get(
  "/",
  asyncHandler(async (req, res) => {
    const empresaId = req.auth.empresaId;

    const contagens = await prisma.produto.groupBy({
      by: ["grupoNome"],
      where: { empresaId, grupoNome: { not: null } },
      _count: { _all: true },
    });

    if (contagens.length === 0) {
      res.json([]);
      return;
    }

    const existentes = await prisma.grupoProduto.findMany({
      where: { empresaId },
      select: { nome: true, disponivel: true, ordem: true },
    });
    const configPorNome = new Map(
      existentes.map((g) => [g.nome, { disponivel: g.disponivel, ordem: g.ordem }]),
    );

    const faltantes = contagens
      .map((c) => c.grupoNome)
      .filter((nome) => !configPorNome.has(nome));
    if (faltantes.length > 0) {
      await prisma.grupoProduto.createMany({
        data: faltantes.map((nome) => ({ empresaId, nome })),
        skipDuplicates: true,
      });
      for (const nome of faltantes) configPorNome.set(nome, { disponivel: true, ordem: null });
    }

    const grupos = contagens
      .map((c) => ({
        nome: c.grupoNome,
        quantidadeProdutos: c._count._all,
        disponivel: configPorNome.get(c.grupoNome)?.disponivel ?? true,
        ordem: configPorNome.get(c.grupoNome)?.ordem ?? null,
      }))
      .sort(compararGrupos);

    res.json(grupos);
  }),
);

const atualizarGrupoSchema = z
  .object({
    nome: z.string().min(1),
    disponivel: z.boolean().optional(),
    // null = tirar a ordem (o grupo volta pra sequência alfabética).
    ordem: z
      .number()
      .int("A ordem precisa ser um número inteiro.")
      .min(1, "A ordem precisa ser maior que zero.")
      .max(9999, "A ordem pode ir no máximo até 9999.")
      .nullable()
      .optional(),
  })
  .refine((d) => d.disponivel !== undefined || d.ordem !== undefined, {
    message: "Nada para atualizar.",
  });

// Garante que a ordem escolhida não está com outro grupo. Um grupo "órfão"
// (sem produto nenhum — ex.: renomeado no ERP) não aparece na tela, então
// não daria pro lojista liberar o número dele: nesse caso a ordem é liberada
// aqui mesmo em vez de barrar.
async function liberarOrdem(empresaId, nome, ordem) {
  const conflito = await prisma.grupoProduto.findFirst({
    where: { empresaId, ordem, nome: { not: nome } },
    select: { id: true, nome: true },
  });
  if (!conflito) return;

  const produtosDoConflito = await prisma.produto.count({
    where: { empresaId, grupoNome: conflito.nome },
  });
  if (produtosDoConflito > 0) {
    throw new HttpError(409, `A ordem ${ordem} já está sendo usada pelo grupo "${conflito.nome}".`);
  }
  await prisma.grupoProduto.update({ where: { id: conflito.id }, data: { ordem: null } });
}

router.patch(
  "/",
  asyncHandler(async (req, res) => {
    // Sem trim no nome: precisa bater exatamente com o `grupoNome` gravado no
    // Produto (a listagem em GET / usa o valor bruto do ERP, sem normalizar
    // espaços) — se o ERP manda o nome com espaço sobrando e a gente
    // trimasse aqui, o upsert criava/alterava uma linha de GrupoProduto com
    // nome diferente da que a listagem usa, e o toggle não tinha efeito
    // nenhum nos produtos de verdade (nem refletia na UI).
    const { nome, disponivel, ordem } = atualizarGrupoSchema.parse(req.body);

    const empresaId = req.auth.empresaId;
    if (ordem != null) await liberarOrdem(empresaId, nome, ordem);

    const dados = {
      ...(disponivel !== undefined ? { disponivel } : {}),
      ...(ordem !== undefined ? { ordem } : {}),
    };
    let grupo;
    try {
      grupo = await prisma.grupoProduto.upsert({
        where: { empresaId_nome: { empresaId, nome } },
        update: dados,
        create: { empresaId, nome, ...dados },
      });
    } catch (err) {
      // Corrida entre duas gravações com a mesma ordem — o índice único barra.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        throw new HttpError(409, `A ordem ${ordem} já está sendo usada por outro grupo.`);
      }
      throw err;
    }

    const quantidadeProdutos = await prisma.produto.count({ where: { empresaId, grupoNome: nome } });
    res.json({
      nome: grupo.nome,
      disponivel: grupo.disponivel,
      ordem: grupo.ordem,
      quantidadeProdutos,
    });
  }),
);

module.exports = router;
