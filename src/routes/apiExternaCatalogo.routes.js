const { Router } = require("express");
const { z, ZodError } = require("zod");
const { Prisma } = require("@prisma/client");
const prisma = require("../lib/prisma");
const { HttpError } = require("../lib/httpError");
const { asyncHandler } = require("../lib/asyncHandler");
const { requireEscopo } = require("../middleware/apiTokenAuth");
const { recalcularMaximoParcelas } = require("../lib/maximoParcelas");

// API externa — RECEBIMENTO de catálogo enviado pelo ERP de terceiro.
// Montado dentro de apiExterna.routes.js, depois da autenticação por token.
//
// Integridade:
// - Toda chave é o id NUMÉRICO do ERP, único dentro da loja (empresaId +
//   codigo) — o mesmo id sempre atualiza o mesmo registro (PUT idempotente).
// - Referências validadas antes de gravar: produto → grupo, variação →
//   tamanho/cor (FKs reais no banco), sku único na loja.
// - Cada item é gravado numa transação própria: ou entra inteiro (produto +
//   grade) ou não entra; os rejeitados voltam em `rejeitados` sem impedir
//   o resto do lote.
// - Só lojas com origemCatalogo = API aceitam envio — numa loja beijaflor o
//   catálogo é do beijaflor e os dois canais nunca se misturam.
const router = Router();

const MAX_INT = 2147483647;
// ids são numéricos por contrato — o ERP se adequa (texto é rejeitado,
// não convertido, pra não aceitar "001" e "1" como a mesma chave).
const idSchema = z
  .number({ error: "Deve ser um número inteiro (não texto)." })
  .int("Deve ser um número inteiro.")
  .positive("Deve ser maior que zero.")
  .max(MAX_INT);

// Valores monetários/quantidades: string decimal ("21.00") ou número.
// Guardados como string até o Prisma (Decimal), sem passar por float.
const decimalSchema = z
  .union([z.number(), z.string().trim().regex(/^\d+(\.\d+)?$/, "Use um número decimal com ponto, ex.: 21.00")])
  .transform((v) => String(v))
  .refine((v) => Number.isFinite(Number(v)) && Number(v) >= 0, "Não pode ser negativo.");

const urlSchema = z
  .string()
  .trim()
  .max(1000)
  .refine((v) => /^https?:\/\//i.test(v), "Use uma URL http(s).");

function loteSchema(maximo) {
  return z.object({
    itens: z
      .array(z.unknown())
      .min(1, "Envie ao menos um item.")
      .max(maximo, `Máximo de ${maximo} itens por envio.`),
  });
}

async function exigirCatalogoApi(req, _res, next) {
  try {
    const empresa = await prisma.empresa.findUnique({
      where: { id: req.apiToken.empresaId },
      select: { id: true, origemCatalogo: true },
    });
    if (empresa.origemCatalogo !== "API") {
      throw new HttpError(
        409,
        "O catálogo desta loja é gerenciado pelo beijaflor ERP — envio pela API não está habilitado.",
      );
    }
    req.empresaApi = empresa;
    next();
  } catch (err) {
    next(err);
  }
}

function mensagensDoErro(err) {
  if (err instanceof ZodError) {
    return err.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message));
  }
  if (err instanceof HttpError) return [err.message];
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
    return ["Conflito de chave única (registro duplicado) — reenvie o item."];
  }
  return null;
}

// Valida e grava item a item. `preparar` (opcional) roda uma vez com todos
// os itens já validados — usado pra carregar as referências do lote numa
// consulta só, em vez de uma por item.
async function processarLote(itensBrutos, schemaItem, gravar, preparar) {
  const resultado = { recebidos: itensBrutos.length, criados: 0, atualizados: 0, rejeitados: [] };

  const validos = [];
  itensBrutos.forEach((bruto, indice) => {
    const parsed = schemaItem.safeParse(bruto);
    const idBruto = bruto && typeof bruto === "object" ? (bruto.id ?? bruto.codigo ?? null) : null;
    if (parsed.success) validos.push({ indice, item: parsed.data });
    else resultado.rejeitados.push({ indice, id: idBruto, erros: mensagensDoErro(parsed.error) });
  });

  const contexto = preparar ? await preparar(validos.map((v) => v.item)) : undefined;

  for (const { indice, item } of validos) {
    try {
      const acao = await gravar(item, contexto);
      if (acao === "criado") resultado.criados++;
      else resultado.atualizados++;
    } catch (err) {
      const erros = mensagensDoErro(err);
      if (!erros) throw err;
      resultado.rejeitados.push({ indice, id: item.id ?? item.codigo ?? null, erros });
    }
  }

  resultado.rejeitados.sort((a, b) => a.indice - b.indice);
  return resultado;
}

// 200 quando ao menos um item entrou (os rejeitados vêm listados); 422
// quando NENHUM entrou — assim um lote 100% recusado aparece como erro no
// Postman/ERP, em vez de passar despercebido num 200.
function responderLote(res, resultado) {
  const aceitos = resultado.criados + resultado.atualizados;
  if (aceitos === 0 && resultado.rejeitados.length > 0) {
    return res.status(422).json({
      message: "Nenhum item foi aceito — veja o motivo de cada um em rejeitados.",
      ...resultado,
    });
  }
  return res.json(resultado);
}

function rotaLote(caminho, { escopo, maximo, schemaItem, gravar, preparar, depois }) {
  router.put(
    caminho,
    requireEscopo(escopo),
    exigirCatalogoApi,
    asyncHandler(async (req, res) => {
      const { itens } = loteSchema(maximo).parse(req.body);
      const empresaId = req.empresaApi.id;
      const resultado = await processarLote(
        itens,
        schemaItem,
        (item, ctx) => gravar(empresaId, item, ctx),
        preparar && ((validos) => preparar(empresaId, validos)),
      );
      if (depois && resultado.criados + resultado.atualizados > 0) await depois(empresaId);
      responderLote(res, resultado);
    }),
  );
}

// ---------------------------------------------------------------- grupos

rotaLote("/grupos", {
  escopo: "catalogo:escrever",
  maximo: 500,
  schemaItem: z.object({
    id: idSchema,
    nome: z.string().trim().min(1).max(80),
    ativo: z.boolean().optional().default(true),
  }),
  // O produto guarda o NOME do grupo (Produto.grupoNome — é assim que a
  // vitrine inteira filtra/agrupa), então renomear um grupo renomeia junto,
  // na mesma transação, o grupo de todos os produtos dele.
  gravar: (empresaId, g) =>
    prisma.$transaction(async (tx) => {
      const [porCodigo, porNome] = await Promise.all([
        tx.grupoProduto.findUnique({ where: { empresaId_codigo: { empresaId, codigo: g.id } } }),
        tx.grupoProduto.findUnique({ where: { empresaId_nome: { empresaId, nome: g.nome } } }),
      ]);

      if (porNome && porNome.codigo != null && porNome.codigo !== g.id) {
        throw new HttpError(409, `O nome "${g.nome}" já é usado pelo grupo id ${porNome.codigo}.`);
      }

      if (porCodigo) {
        if (porNome && porNome.id !== porCodigo.id) {
          throw new HttpError(409, `Já existe outro grupo com o nome "${g.nome}".`);
        }
        if (porCodigo.nome !== g.nome) {
          await tx.produto.updateMany({
            where: { empresaId, grupoNome: porCodigo.nome },
            data: { grupoNome: g.nome },
          });
        }
        await tx.grupoProduto.update({
          where: { id: porCodigo.id },
          data: { nome: g.nome, disponivel: g.ativo },
        });
        return "atualizado";
      }

      // Linha sem código com o mesmo nome (criada pela tela de grupos do
      // admin, que guarda disponibilidade/opcionais) — adota em vez de
      // duplicar, preservando as categorias de opcionais já configuradas.
      if (porNome) {
        await tx.grupoProduto.update({ where: { id: porNome.id }, data: { codigo: g.id, disponivel: g.ativo } });
        return "atualizado";
      }

      await tx.grupoProduto.create({ data: { empresaId, codigo: g.id, nome: g.nome, disponivel: g.ativo } });
      return "criado";
    }),
});

// ------------------------------------------------------- tamanhos e cores

rotaLote("/tamanhos", {
  escopo: "catalogo:escrever",
  maximo: 500,
  schemaItem: z.object({
    id: idSchema,
    nome: z.string().trim().min(1).max(40),
    ordem: z.number().int().min(0).max(MAX_INT).optional(),
  }),
  gravar: async (empresaId, t) => {
    const existente = await prisma.tamanho.findUnique({ where: { empresaId_codigo: { empresaId, codigo: t.id } } });
    if (existente) {
      await prisma.tamanho.update({
        where: { id: existente.id },
        data: { nome: t.nome, ...(t.ordem !== undefined && { ordem: t.ordem }) },
      });
      return "atualizado";
    }
    await prisma.tamanho.create({ data: { empresaId, codigo: t.id, nome: t.nome, ordem: t.ordem ?? 0 } });
    return "criado";
  },
});

rotaLote("/cores", {
  escopo: "catalogo:escrever",
  maximo: 500,
  schemaItem: z.object({
    id: idSchema,
    nome: z.string().trim().min(1).max(40),
    hex: z
      .string()
      .trim()
      .regex(/^#[0-9A-Fa-f]{6}$/, "Use o formato #RRGGBB.")
      .nullable()
      .optional(),
  }),
  gravar: async (empresaId, c) => {
    const existente = await prisma.cor.findUnique({ where: { empresaId_codigo: { empresaId, codigo: c.id } } });
    const data = { nome: c.nome, ...(c.hex !== undefined && { hex: c.hex ? c.hex.toUpperCase() : null }) };
    if (existente) {
      await prisma.cor.update({ where: { id: existente.id }, data });
      return "atualizado";
    }
    await prisma.cor.create({ data: { empresaId, codigo: c.id, ...data } });
    return "criado";
  },
});

// --------------------------------------------------- formas de pagamento

rotaLote("/formas-pagamento", {
  escopo: "pagamentos:escrever",
  maximo: 100,
  schemaItem: z.object({
    id: idSchema,
    descricao: z.string().trim().min(1).max(80),
    maximoParcelas: z.number().int().min(1).max(36).optional().default(1),
    ativo: z.boolean().optional().default(true),
  }),
  // FormaPagamento.codigo é texto (vem assim do beijaflor) — o id numérico
  // do ERP de terceiro é gravado como texto ("1", "2"...), mesma chave única.
  // Em loja API o ERP é a fonte da verdade, então `ativo` controla direto a
  // exibição no checkout (usaNoSite).
  gravar: async (empresaId, f) => {
    const codigo = String(f.id);
    const existente = await prisma.formaPagamento.findUnique({
      where: { empresaId_codigo: { empresaId, codigo } },
    });
    const data = { nome: f.descricao, maximoParcelas: f.maximoParcelas, usaNoSite: f.ativo };
    if (existente) {
      await prisma.formaPagamento.update({ where: { id: existente.id }, data });
      return "atualizado";
    }
    await prisma.formaPagamento.create({ data: { empresaId, codigo, ...data } });
    return "criado";
  },
  depois: (empresaId) => recalcularMaximoParcelas(prisma, empresaId),
});

// ----------------------------------------------------------------- cupons

const cupomSchema = z
  .object({
    // Mesmas regras do cadastro de cupom no admin (routes/cupons.routes.js).
    codigo: z
      .string()
      .trim()
      .min(6, "O código deve ter pelo menos 6 caracteres.")
      .max(40)
      .transform((v) => v.toUpperCase())
      .refine((v) => /^[A-Z0-9]+$/.test(v), "Use apenas letras e números, sem espaços ou símbolos."),
    descricao: z.string().trim().max(200).nullable().optional(),
    tipo: z.enum(["VALOR", "PERCENTUAL", "FRETE_GRATIS"]),
    valor: decimalSchema.nullable().optional(),
    valorCompraMinima: decimalSchema.nullable().optional(),
    dataVencimento: z.coerce.date().nullable().optional(),
    limiteUsos: z.number().int().positive().max(MAX_INT).nullable().optional(),
    ativo: z.boolean().optional().default(true),
  })
  .superRefine((c, ctx) => {
    if (c.tipo === "FRETE_GRATIS") {
      if (c.valor != null) ctx.addIssue({ code: "custom", path: ["valor"], message: "Cupom de frete grátis não tem valor." });
    } else if (c.valor == null || Number(c.valor) <= 0) {
      ctx.addIssue({ code: "custom", path: ["valor"], message: "Informe o valor do desconto." });
    } else if (c.tipo === "PERCENTUAL" && Number(c.valor) > 100) {
      ctx.addIssue({ code: "custom", path: ["valor"], message: "O percentual não pode ser maior que 100." });
    }
  });

rotaLote("/cupons", {
  escopo: "cupons:escrever",
  maximo: 500,
  schemaItem: cupomSchema,
  // usosRealizados nunca vem do ERP — é contado aqui, a cada pedido.
  gravar: async (empresaId, c) => {
    const existente = await prisma.cupom.findUnique({ where: { empresaId_codigo: { empresaId, codigo: c.codigo } } });
    const data = {
      descricao: c.descricao ?? null,
      tipo: c.tipo,
      valor: c.tipo === "FRETE_GRATIS" ? null : c.valor,
      valorCompraMinima: c.valorCompraMinima ?? null,
      dataVencimento: c.dataVencimento ?? null,
      limiteUsos: c.limiteUsos ?? null,
      ativo: c.ativo,
    };
    if (existente) {
      await prisma.cupom.update({ where: { id: existente.id }, data });
      return "atualizado";
    }
    await prisma.cupom.create({ data: { empresaId, codigo: c.codigo, ...data } });
    return "criado";
  },
});

// --------------------------------------------------------------- produtos

const gradeSchema = z
  .object({
    sku: z.string().trim().min(1).max(40),
    tamanhoId: idSchema.nullable().optional(),
    corId: idSchema.nullable().optional(),
    estoque: decimalSchema,
    imagem: urlSchema.nullable().optional(),
  })
  .refine((g) => g.tamanhoId != null || g.corId != null, "Informe tamanhoId e/ou corId.");

const produtoSchema = z
  .object({
    id: idSchema,
    nome: z.string().trim().min(1).max(160),
    descricao: z.string().trim().max(5000).nullable().optional(),
    grupoId: idSchema,
    ean: z.string().trim().max(20).nullable().optional(),
    unidade: z.string().trim().min(1).max(6),
    preco: decimalSchema,
    precoPromocional: decimalSchema.nullable().optional(),
    estoque: decimalSchema.optional(),
    ativo: z.boolean().optional().default(true),
    imagens: z.array(urlSchema).max(3).optional().default([]),
    grade: z.array(gradeSchema).max(200).optional().default([]),
  })
  .superRefine((p, ctx) => {
    if (p.precoPromocional != null && Number(p.precoPromocional) > 0 && Number(p.precoPromocional) >= Number(p.preco)) {
      ctx.addIssue({ code: "custom", path: ["precoPromocional"], message: "Deve ser menor que preco." });
    }
    const skus = new Set();
    const combinacoes = new Set();
    p.grade.forEach((g, i) => {
      if (skus.has(g.sku)) ctx.addIssue({ code: "custom", path: ["grade", i, "sku"], message: `sku "${g.sku}" repetido.` });
      skus.add(g.sku);
      const combinacao = `${g.tamanhoId ?? "-"}/${g.corId ?? "-"}`;
      if (combinacoes.has(combinacao)) {
        ctx.addIssue({ code: "custom", path: ["grade", i], message: "Combinação de tamanho e cor repetida." });
      }
      combinacoes.add(combinacao);
    });
  });

function somarSaldos(grade) {
  return grade.reduce((soma, g) => soma + Number(g.estoque), 0).toFixed(3);
}

// Referências do lote inteiro em 3 consultas: grupo (codigo → nome) e
// tamanho/cor (codigo → cuid, que é o que a FK da variação usa).
async function prepararReferenciasProdutos(empresaId, produtos) {
  const gruposIds = [...new Set(produtos.map((p) => p.grupoId))];
  const tamanhosIds = [...new Set(produtos.flatMap((p) => p.grade.map((g) => g.tamanhoId)).filter((v) => v != null))];
  const coresIds = [...new Set(produtos.flatMap((p) => p.grade.map((g) => g.corId)).filter((v) => v != null))];

  const [grupos, tamanhos, cores] = await Promise.all([
    prisma.grupoProduto.findMany({ where: { empresaId, codigo: { in: gruposIds } }, select: { codigo: true, nome: true } }),
    prisma.tamanho.findMany({ where: { empresaId, codigo: { in: tamanhosIds } }, select: { codigo: true, id: true } }),
    prisma.cor.findMany({ where: { empresaId, codigo: { in: coresIds } }, select: { codigo: true, id: true } }),
  ]);

  return {
    grupos: new Map(grupos.map((g) => [g.codigo, g.nome])),
    tamanhos: new Map(tamanhos.map((t) => [t.codigo, t.id])),
    cores: new Map(cores.map((c) => [c.codigo, c.id])),
  };
}

async function gravarProduto(empresaId, p, refs) {
  const grupoNome = refs.grupos.get(p.grupoId);
  if (!grupoNome) {
    throw new HttpError(422, `grupoId ${p.grupoId} não existe nesta loja — envie o grupo antes (PUT /v1/grupos).`);
  }
  const erros = [];
  p.grade.forEach((g, i) => {
    if (g.tamanhoId != null && !refs.tamanhos.has(g.tamanhoId)) {
      erros.push(`grade.${i}.tamanhoId: tamanho ${g.tamanhoId} não existe — envie antes (PUT /v1/tamanhos).`);
    }
    if (g.corId != null && !refs.cores.has(g.corId)) {
      erros.push(`grade.${i}.corId: cor ${g.corId} não existe — envie antes (PUT /v1/cores).`);
    }
  });
  if (erros.length) throw new HttpError(422, erros.join(" | "));

  return prisma.$transaction(async (tx) => {
    const existente = await tx.produto.findUnique({
      where: { empresaId_codigo: { empresaId, codigo: p.id } },
      select: { id: true },
    });

    // sku é único na loja — não pode estar em uso por outro produto.
    if (p.grade.length > 0) {
      const emUso = await tx.produtoGrade.findMany({
        where: {
          empresaId,
          sku: { in: p.grade.map((g) => g.sku) },
          ...(existente ? { produtoId: { not: existente.id } } : {}),
        },
        select: { sku: true, produto: { select: { codigo: true } } },
      });
      if (emUso.length > 0) {
        throw new HttpError(
          409,
          emUso.map((g) => `sku "${g.sku}" já pertence ao produto id ${g.produto.codigo}.`).join(" | "),
        );
      }
    }

    const [imagem1, imagem2, imagem3] = p.imagens;
    const dados = {
      descricao: p.nome,
      informacoes: p.descricao ?? null,
      codigoBarras: p.ean ?? null,
      unidade: p.unidade,
      grupoNome,
      precoUnitario: p.preco,
      precoNormal: p.preco,
      // Coluna não-nula: 0 = sem promoção (mesma convenção do beijaflor,
      // ver precoResolver.js).
      precoPromocional: p.precoPromocional ?? "0",
      ativo: p.ativo,
      imagem1: imagem1 ?? null,
      imagem2: imagem2 ?? null,
      imagem3: imagem3 ?? null,
      // Com grade o saldo é sempre a soma das variações; sem grade e sem
      // estoque informado, mantém o saldo atual (0 no cadastro novo).
      ...(p.grade.length > 0
        ? { saldo: somarSaldos(p.grade) }
        : p.estoque !== undefined
          ? { saldo: p.estoque }
          : {}),
    };

    // usaNoSite nunca vem do ERP — é a chave liga/desliga do lojista no admin.
    const produto = existente
      ? await tx.produto.update({ where: { id: existente.id }, data: dados, select: { id: true } })
      : await tx.produto.create({
          data: {
            empresaId,
            codigo: p.id,
            saldo: "0",
            custoUnitario: "0",
            porcDescontoMaximo: "0",
            peso: "0",
            tara: "0",
            ...dados,
          },
          select: { id: true },
        });

    // Grade enviada substitui a anterior inteira (grade vazia = sem grade).
    await tx.produtoGrade.deleteMany({
      where: { produtoId: produto.id, sku: { notIn: p.grade.map((g) => g.sku) } },
    });
    for (const g of p.grade) {
      const dadosGrade = {
        tamanhoId: g.tamanhoId != null ? refs.tamanhos.get(g.tamanhoId) : null,
        corId: g.corId != null ? refs.cores.get(g.corId) : null,
        saldo: g.estoque,
        imagem: g.imagem ?? null,
      };
      await tx.produtoGrade.upsert({
        where: { empresaId_sku: { empresaId, sku: g.sku } },
        create: { empresaId, produtoId: produto.id, sku: g.sku, ...dadosGrade },
        update: dadosGrade,
      });
    }

    return existente ? "atualizado" : "criado";
  });
}

rotaLote("/produtos", {
  escopo: "catalogo:escrever",
  maximo: 100,
  schemaItem: produtoSchema,
  preparar: prepararReferenciasProdutos,
  gravar: gravarProduto,
});

// Atualização rápida e parcial (estoque/preço/ativo) — só mexe no que veio
// e nunca cria produto/variação.
const produtoParcialSchema = z
  .object({
    id: idSchema,
    sku: z.string().trim().min(1).max(40).optional(),
    estoque: decimalSchema.optional(),
    preco: decimalSchema.optional(),
    precoPromocional: decimalSchema.nullable().optional(),
    ativo: z.boolean().optional(),
  })
  .refine(
    (p) => p.estoque !== undefined || p.preco !== undefined || p.precoPromocional !== undefined || p.ativo !== undefined,
    "Informe ao menos um campo: estoque, preco, precoPromocional ou ativo.",
  );

router.patch(
  "/produtos",
  requireEscopo("catalogo:escrever"),
  exigirCatalogoApi,
  asyncHandler(async (req, res) => {
    const { itens } = loteSchema(1000).parse(req.body);
    const empresaId = req.empresaApi.id;

    const resultado = await processarLote(itens, produtoParcialSchema, (p) =>
      prisma.$transaction(async (tx) => {
        const produto = await tx.produto.findUnique({
          where: { empresaId_codigo: { empresaId, codigo: p.id } },
          select: { id: true, precoNormal: true, _count: { select: { grades: true } } },
        });
        if (!produto) throw new HttpError(404, `Produto id ${p.id} não existe — envie antes (PUT /v1/produtos).`);

        const precoFinal = p.preco ?? produto.precoNormal.toString();
        if (p.precoPromocional != null && Number(p.precoPromocional) > 0 && Number(p.precoPromocional) >= Number(precoFinal)) {
          throw new HttpError(422, "precoPromocional: deve ser menor que preco.");
        }

        const dados = {
          ...(p.preco !== undefined && { precoNormal: p.preco, precoUnitario: p.preco }),
          ...(p.precoPromocional !== undefined && { precoPromocional: p.precoPromocional ?? "0" }),
          ...(p.ativo !== undefined && { ativo: p.ativo }),
        };

        if (p.estoque !== undefined) {
          if (p.sku) {
            const grade = await tx.produtoGrade.findUnique({ where: { empresaId_sku: { empresaId, sku: p.sku } } });
            if (!grade || grade.produtoId !== produto.id) {
              throw new HttpError(404, `sku "${p.sku}" não pertence ao produto id ${p.id}.`);
            }
            await tx.produtoGrade.update({ where: { id: grade.id }, data: { saldo: p.estoque } });
            const soma = await tx.produtoGrade.aggregate({ where: { produtoId: produto.id }, _sum: { saldo: true } });
            dados.saldo = soma._sum.saldo ?? "0";
          } else if (produto._count.grades > 0) {
            throw new HttpError(422, "Produto com grade: informe o sku pra atualizar o estoque da variação.");
          } else {
            dados.saldo = p.estoque;
          }
        } else if (p.sku) {
          throw new HttpError(422, "sku só é usado junto com estoque.");
        }

        if (Object.keys(dados).length > 0) await tx.produto.update({ where: { id: produto.id }, data: dados });
        return "atualizado";
      }),
    );

    responderLote(res, resultado);
  }),
);

module.exports = router;
