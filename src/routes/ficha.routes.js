const { Router } = require("express");
const { z } = require("zod");
const prisma = require("../lib/prisma");
const { HttpError } = require("../lib/httpError");
const { asyncHandler } = require("../lib/asyncHandler");
const { authenticate, requireRole } = require("../middleware/auth");
const { upsertEmLote } = require("../lib/upsertLote");
const { baixarRelatorioProdutosFiscal, comSessaoDaEmpresa, erroDoErp } = require("../lib/beijaflorWeb");

// Ficha técnica, produção e formação de preço — usado pelo app Beijaflorficha.
// Só grava nas tabelas Ficha* (ver o fim do schema.prisma): não toca no
// catálogo da loja. No ERP, só baixa o relatório de custos (somente leitura,
// com o login do site da integração). Os cálculos de exibição (custo por unidade,
// preço sugerido, margem) ficam no app; aqui só o que precisa ser confiável:
// validar a ficha e congelar o custo do dia na produção.

const router = Router();

router.use(authenticate, requireRole("ADM"));

const PCTS = ["impostosPct", "cartaoPct", "comissaoPct", "outrasPct", "despesasAdmPct", "margemPct"];
const INT_MAX = 2147483647;

const num = (v) => (v === null || v === undefined ? null : Number(v));

function empresaIdDe(req) {
  if (!req.auth.empresaId) throw new HttpError(403, "Usuário sem loja vinculada.");
  return req.auth.empresaId;
}

async function carregarCatalogo(empresaId, codigos) {
  const unicos = [...new Set(codigos.filter((c) => c !== null && c !== undefined))];
  if (unicos.length === 0) return new Map();
  const produtos = await prisma.fichaCustoProduto.findMany({
    where: { empresaId, codigo: { in: unicos } },
  });
  return new Map(produtos.map((p) => [p.codigo, p]));
}

function serializarProdutoCusto(p) {
  return {
    codigo: p.codigo,
    descricao: p.descricao,
    unidade: p.unidade,
    codigoBarras: p.codigoBarras,
    grupo: p.grupo,
    subgrupo: p.subgrupo,
    custo: num(p.custo),
    venda: num(p.venda),
    atualizadoEm: p.updatedAt,
  };
}

// Percentuais que a loja inclui além dos fixos (frete, royalties…), gravados em
// JSON. O que não tiver o formato esperado fica de fora.
function lerAdicionais(json) {
  if (!Array.isArray(json)) return [];
  return json
    .filter((a) => a && typeof a.id === "string" && typeof a.nome === "string" && Number.isFinite(Number(a.pct)))
    .map((a) => ({ id: a.id, nome: a.nome, pct: Number(a.pct), tipo: a.tipo === "fixa" ? "fixa" : "variavel" }));
}

// Valores próprios da ficha para os adicionais ({ id: pct }).
function lerAdicionaisFicha(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return {};
  return Object.fromEntries(
    Object.entries(json).filter(([, v]) => typeof v === "number" && Number.isFinite(v)),
  );
}

async function carregarParametros(empresaId) {
  const p = await prisma.fichaParametrosPreco.findUnique({ where: { empresaId } });
  return {
    ...Object.fromEntries(PCTS.map((k) => [k, p ? num(p[k]) : 0])),
    pctsAdicionais: lerAdicionais(p?.pctsAdicionais),
    despesasFixasMes: p ? num(p.despesasFixasMes) : null,
    faturamentoMes: p ? num(p.faturamentoMes) : null,
  };
}

// ── Sessão ───────────────────────────────────────────────────────────

router.get(
  "/sessao",
  asyncHandler(async (req, res) => {
    const empresaId = empresaIdDe(req);
    const [empresa, ultimaImportacao, produtosComCusto] = await Promise.all([
      prisma.empresa.findUnique({ where: { id: empresaId } }),
      prisma.fichaCustoImportacao.findFirst({ where: { empresaId }, orderBy: { createdAt: "desc" } }),
      prisma.fichaCustoProduto.count({ where: { empresaId } }),
    ]);
    if (!empresa) throw new HttpError(404, "Empresa não encontrada.");
    res.json({
      empresa: { id: empresa.id, nome: empresa.nomeLoja || empresa.nome, slug: empresa.slug },
      erpDisponivel: erpDisponivel(empresa),
      ultimaImportacao,
      produtosComCusto,
    });
  }),
);

// O relatório de custos sai do site do beijaflor ERP com o login/senha da
// integração da loja.
function erpDisponivel(empresa) {
  return (
    empresa.origemCatalogo === "BEIJAFLOR" && Boolean(empresa.erpLoginCifrado && empresa.erpSenhaCifrada)
  );
}

// ── Custos importados ────────────────────────────────────────────────

const buscaCustosSchema = z.object({
  busca: z.string().trim().max(100).optional().default(""),
  pagina: z.coerce.number().int().min(1).optional().default(1),
  porPagina: z.coerce.number().int().min(1).max(200).optional().default(50),
});

router.get(
  "/custos",
  asyncHandler(async (req, res) => {
    const empresaId = empresaIdDe(req);
    const { busca, pagina, porPagina } = buscaCustosSchema.parse(req.query);

    const where = { empresaId };
    if (/^\d+$/.test(busca)) {
      // Número: código do ERP ou código de barras.
      const n = Number(busca);
      where.OR = [{ codigoBarras: busca }, ...(n <= INT_MAX ? [{ codigo: n }] : [])];
    } else if (busca) {
      where.AND = busca
        .split(/\s+/)
        .filter(Boolean)
        .map((termo) => ({ descricao: { contains: termo, mode: "insensitive" } }));
    }

    const [itens, total] = await Promise.all([
      prisma.fichaCustoProduto.findMany({
        where,
        orderBy: [{ descricao: "asc" }],
        skip: (pagina - 1) * porPagina,
        take: porPagina,
      }),
      prisma.fichaCustoProduto.count({ where }),
    ]);

    res.json({ itens: itens.map(serializarProdutoCusto), total, pagina, porPagina });
  }),
);

// Baixa o relatório "Produtos - Dados Fiscais" do ERP e devolve o .xls como
// veio. Não grava nada: o app lê o arquivo, mostra a prévia e só então envia
// os produtos em POST /custos/importacoes, igual ao arquivo exportado à mão.
router.get(
  "/custos/relatorio-erp",
  asyncHandler(async (req, res) => {
    const empresaId = empresaIdDe(req);
    const empresa = await prisma.empresa.findUnique({ where: { id: empresaId } });
    if (!empresa) throw new HttpError(404, "Empresa não encontrada.");
    if (!erpDisponivel(empresa)) {
      throw new HttpError(409, "Loja sem login do site do beijaflor ERP configurado na integração.");
    }
    let arquivo;
    try {
      arquivo = await comSessaoDaEmpresa(empresa, baixarRelatorioProdutosFiscal);
    } catch (err) {
      throw erroDoErp(err);
    }
    res.set({
      "Content-Type": "application/vnd.ms-excel",
      "Content-Disposition": 'attachment; filename="produtos-dados-fiscais.xls"',
      "Cache-Control": "no-store",
    });
    res.send(arquivo);
  }),
);

router.get(
  "/custos/importacoes",
  asyncHandler(async (req, res) => {
    const empresaId = empresaIdDe(req);
    const importacoes = await prisma.fichaCustoImportacao.findMany({
      where: { empresaId },
      orderBy: { createdAt: "desc" },
      take: 30,
    });
    res.json(importacoes);
  }),
);

const textoOpcional = (max) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => v || null);

const importacaoSchema = z.object({
  arquivoNome: z.string().trim().min(1).max(255),
  emitidoEm: textoOpcional(60),
  // "Total geral de registros" do relatório — confere que nada se perdeu na leitura.
  totalInformado: z.number().int().nonnegative().nullable().optional(),
  produtos: z
    .array(
      z.object({
        codigo: z.number().int().positive().max(INT_MAX),
        descricao: z.string().trim().min(1).max(255),
        unidade: z.string().trim().max(10).optional().default(""),
        codigoBarras: textoOpcional(60),
        grupo: textoOpcional(120),
        subgrupo: textoOpcional(120),
        custo: z.number().finite().min(0).max(1e9),
        venda: z.number().finite().min(0).max(1e9),
      }),
    )
    .min(1, "O arquivo não tem produtos.")
    .max(50000),
});

router.post(
  "/custos/importacoes",
  asyncHandler(async (req, res) => {
    const empresaId = empresaIdDe(req);
    const dados = importacaoSchema.parse(req.body);

    if (dados.totalInformado != null && dados.totalInformado !== dados.produtos.length) {
      throw new HttpError(
        400,
        `O relatório informa ${dados.totalInformado} produtos, mas ${dados.produtos.length} foram lidos. Nada foi importado.`,
      );
    }
    const vistos = new Set();
    for (const p of dados.produtos) {
      if (vistos.has(p.codigo)) throw new HttpError(400, `Código ${p.codigo} repetido no arquivo.`);
      vistos.add(p.codigo);
    }

    const importacao = await prisma.$transaction(
      async (tx) => {
        const existentes = new Set(
          (await tx.fichaCustoProduto.findMany({ where: { empresaId }, select: { codigo: true } })).map(
            (p) => p.codigo,
          ),
        );
        const novos = dados.produtos.filter((p) => !existentes.has(p.codigo)).length;

        const registro = await tx.fichaCustoImportacao.create({
          data: {
            empresaId,
            arquivoNome: dados.arquivoNome,
            emitidoEm: dados.emitidoEm,
            totalProdutos: dados.produtos.length,
            novos,
            atualizados: dados.produtos.length - novos,
            usuarioId: req.auth.sub ?? null,
          },
        });

        await upsertEmLote(
          tx,
          "FichaCustoProduto",
          [
            "empresaId",
            "codigo",
            "descricao",
            "unidade",
            "codigoBarras",
            "grupo",
            "subgrupo",
            "custo",
            "venda",
            "importacaoId",
          ],
          ["empresaId", "codigo"],
          dados.produtos.map((p) => ({
            ...p,
            unidade: p.unidade.toUpperCase(),
            empresaId,
            importacaoId: registro.id,
          })),
        );
        return registro;
      },
      { timeout: 120000, maxWait: 10000 },
    );

    res.status(201).json(importacao);
  }),
);

// ── Parâmetros de preço da loja ──────────────────────────────────────

const pctObrigatorio = z.number().finite().min(0).max(99.999);
const valorOpcional = z.number().finite().min(0).max(1e12).nullable().optional();

const MAX_ADICIONAIS = 20;

const adicionalSchema = z.object({
  id: z.string().trim().min(1).max(40),
  nome: z.string().trim().min(1, "Informe o nome de cada percentual adicional.").max(60),
  pct: pctObrigatorio,
  tipo: z.enum(["variavel", "fixa"]),
});

const parametrosSchema = z.object({
  ...Object.fromEntries(PCTS.map((k) => [k, pctObrigatorio])),
  pctsAdicionais: z
    .array(adicionalSchema)
    .max(MAX_ADICIONAIS, `No máximo ${MAX_ADICIONAIS} percentuais adicionais.`)
    .optional()
    .default([])
    .refine((l) => new Set(l.map((a) => a.id)).size === l.length, "Percentual adicional repetido.")
    .refine(
      (l) => new Set(l.map((a) => a.nome.toLocaleLowerCase("pt-BR"))).size === l.length,
      "Dois percentuais adicionais com o mesmo nome.",
    ),
  despesasFixasMes: valorOpcional,
  faturamentoMes: valorOpcional,
});

// `adicionais`: os valores (em %) dos percentuais adicionais que valem.
function exigirSomaValida(pcts, adicionais = []) {
  const soma = PCTS.reduce((s, k) => s + (pcts[k] ?? 0), 0) + adicionais.reduce((s, v) => s + v, 0);
  if (soma >= 100) {
    throw new HttpError(
      400,
      `Os percentuais somam ${soma.toLocaleString("pt-BR")}% do preço de venda — precisam ficar abaixo de 100%.`,
    );
  }
}

router.get(
  "/parametros",
  asyncHandler(async (req, res) => {
    res.json(await carregarParametros(empresaIdDe(req)));
  }),
);

router.put(
  "/parametros",
  asyncHandler(async (req, res) => {
    const empresaId = empresaIdDe(req);
    const dados = parametrosSchema.parse(req.body);
    exigirSomaValida(dados, dados.pctsAdicionais.map((a) => a.pct));
    const valores = {
      ...Object.fromEntries(PCTS.map((k) => [k, dados[k]])),
      pctsAdicionais: dados.pctsAdicionais,
      despesasFixasMes: dados.despesasFixasMes ?? null,
      faturamentoMes: dados.faturamentoMes ?? null,
    };
    await prisma.fichaParametrosPreco.upsert({
      where: { empresaId },
      create: { empresaId, ...valores },
      update: valores,
    });
    res.json(await carregarParametros(empresaId));
  }),
);

// ── Fichas técnicas ──────────────────────────────────────────────────

function serializarFicha(ficha, catalogo) {
  const produto = catalogo.get(ficha.produtoCodigo);
  return {
    id: ficha.id,
    produtoCodigo: ficha.produtoCodigo,
    nome: ficha.nome,
    rendimento: num(ficha.rendimento),
    unidadeRendimento: ficha.unidadeRendimento,
    observacoes: ficha.observacoes,
    ativo: ficha.ativo,
    ...Object.fromEntries(PCTS.map((k) => [k, num(ficha[k])])),
    pctsAdicionais: lerAdicionaisFicha(ficha.pctsAdicionais),
    createdAt: ficha.createdAt,
    updatedAt: ficha.updatedAt,
    produto: produto ? serializarProdutoCusto(produto) : null,
    itens: ficha.itens
      .slice()
      .sort((a, b) => a.ordem - b.ordem)
      .map((i) => {
        const cat = i.produtoCodigo === null ? undefined : catalogo.get(i.produtoCodigo);
        return {
          id: i.id,
          produtoCodigo: i.produtoCodigo,
          descricao: i.descricao,
          unidadeErp: i.unidadeErp,
          quantidade: num(i.quantidade),
          unidade: i.unidade,
          fatorConversao: num(i.fatorConversao),
          custoManual: num(i.custoManual),
          // Custo atual do catálogo (última importação) — null no avulso ou
          // se o produto nunca foi importado.
          custoImportado: cat ? num(cat.custo) : null,
          // Unidade atual no ERP: se mudou desde que a ficha foi gravada, o
          // fator de conversão pode ter ficado errado (o app avisa).
          unidadeErpAtual: cat ? cat.unidade : null,
        };
      }),
  };
}

async function serializarFichas(empresaId, fichas) {
  const codigos = fichas.flatMap((f) => [f.produtoCodigo, ...f.itens.map((i) => i.produtoCodigo)]);
  const catalogo = await carregarCatalogo(empresaId, codigos);
  return fichas.map((f) => serializarFicha(f, catalogo));
}

function resumoProducao(p) {
  return {
    id: p.id,
    fichaId: p.fichaId,
    produtoCodigo: p.produtoCodigo,
    nome: p.nome,
    data: p.data,
    lotes: num(p.lotes),
    unidade: p.unidade,
    quantidadePrevista: num(p.quantidadePrevista),
    quantidadeProduzida: num(p.quantidadeProduzida),
    custoPrevisto: num(p.custoPrevisto),
    custoReal: num(p.custoReal),
    observacoes: p.observacoes,
    createdAt: p.createdAt,
  };
}

router.get(
  "/fichas",
  asyncHandler(async (req, res) => {
    const empresaId = empresaIdDe(req);
    const fichas = await prisma.fichaTecnica.findMany({
      where: { empresaId },
      include: { itens: true, _count: { select: { producoes: true } } },
      orderBy: { nome: "asc" },
    });
    // Última produção de cada ficha (rendimento e custo real mais recentes).
    const ultimas = await prisma.fichaProducao.findMany({
      where: { empresaId },
      orderBy: [{ data: "desc" }, { createdAt: "desc" }],
      distinct: ["fichaId"],
    });
    const ultimaPorFicha = new Map(ultimas.map((p) => [p.fichaId, resumoProducao(p)]));
    const serializadas = await serializarFichas(empresaId, fichas);
    res.json(
      serializadas.map((f, i) => ({
        ...f,
        totalProducoes: fichas[i]._count.producoes,
        ultimaProducao: ultimaPorFicha.get(f.id) ?? null,
      })),
    );
  }),
);

async function buscarFichaDaEmpresa(empresaId, id) {
  const ficha = await prisma.fichaTecnica.findFirst({ where: { id, empresaId }, include: { itens: true } });
  if (!ficha) throw new HttpError(404, "Ficha técnica não encontrada.");
  return ficha;
}

router.get(
  "/fichas/:id",
  asyncHandler(async (req, res) => {
    const empresaId = empresaIdDe(req);
    const ficha = await buscarFichaDaEmpresa(empresaId, req.params.id);
    const [serializada] = await serializarFichas(empresaId, [ficha]);
    const producoes = await prisma.fichaProducao.findMany({
      where: { empresaId, fichaId: ficha.id },
      orderBy: [{ data: "desc" }, { createdAt: "desc" }],
      take: 100,
    });
    res.json({ ...serializada, producoes: producoes.map(resumoProducao) });
  }),
);

const pctFicha = z.number().finite().min(0).max(99.999).nullable().optional();
const unidadeSchema = z
  .string()
  .trim()
  .min(1, "Informe a unidade.")
  .max(10)
  .transform((u) => u.toUpperCase());

const itemFichaSchema = z.object({
  produtoCodigo: z.number().int().positive().max(INT_MAX).nullable(),
  descricao: z.string().trim().max(255).optional().default(""),
  unidadeErp: z.string().trim().max(10).optional().default(""),
  quantidade: z.number().finite().positive("A quantidade de cada insumo precisa ser maior que zero.").max(1e9),
  unidade: unidadeSchema,
  fatorConversao: z.number().finite().positive("O fator de conversão precisa ser maior que zero.").max(1e9),
  custoManual: z.number().finite().min(0).max(1e9).nullable().optional(),
});

const fichaSchema = z.object({
  produtoCodigo: z.number().int().positive().max(INT_MAX),
  rendimento: z.number().finite().positive("O rendimento precisa ser maior que zero.").max(1e9),
  unidadeRendimento: unidadeSchema,
  observacoes: z.string().max(5000).nullable().optional(),
  ativo: z.boolean().optional().default(true),
  ...Object.fromEntries(PCTS.map((k) => [k, pctFicha])),
  pctsAdicionais: z
    .record(z.string().max(40), pctObrigatorio)
    .optional()
    .default({})
    .refine((r) => Object.keys(r).length <= MAX_ADICIONAIS, "Percentuais adicionais demais."),
  itens: z.array(itemFichaSchema).max(300),
});

// Valida a ficha contra o catálogo de custos e devolve os dados prontos pra gravar.
async function prepararFicha(empresaId, dados) {
  const catalogo = await carregarCatalogo(empresaId, [
    dados.produtoCodigo,
    ...dados.itens.map((i) => i.produtoCodigo),
  ]);

  const produto = catalogo.get(dados.produtoCodigo);
  if (!produto) {
    throw new HttpError(400, `Produto final ${dados.produtoCodigo} não está no catálogo de custos importado.`);
  }

  const padrao = await carregarParametros(empresaId);
  // Valor próprio só dos adicionais que a loja ainda tem (os apagados saem da ficha).
  const adicionaisProprios = Object.fromEntries(
    padrao.pctsAdicionais.filter((a) => dados.pctsAdicionais[a.id] !== undefined).map((a) => [a.id, dados.pctsAdicionais[a.id]]),
  );
  exigirSomaValida(
    Object.fromEntries(PCTS.map((k) => [k, dados[k] ?? padrao[k]])),
    padrao.pctsAdicionais.map((a) => adicionaisProprios[a.id] ?? a.pct),
  );

  const itens = dados.itens.map((item, ordem) => {
    const base = {
      ordem,
      quantidade: item.quantidade,
      unidade: item.unidade,
      fatorConversao: item.fatorConversao,
      custoManual: item.custoManual ?? null,
    };
    if (item.produtoCodigo === null) {
      if (!item.descricao) throw new HttpError(400, `Informe a descrição do item avulso ${ordem + 1}.`);
      if (!item.unidadeErp) throw new HttpError(400, `Informe a unidade de custo do item "${item.descricao}".`);
      if (item.custoManual == null) {
        throw new HttpError(400, `Informe o custo do item avulso "${item.descricao}".`);
      }
      return {
        ...base,
        produtoCodigo: null,
        descricao: item.descricao,
        unidadeErp: item.unidadeErp.toUpperCase(),
      };
    }
    if (item.produtoCodigo === dados.produtoCodigo) {
      throw new HttpError(400, "O produto final não pode ser insumo da própria ficha.");
    }
    const cat = catalogo.get(item.produtoCodigo);
    if (!cat) {
      throw new HttpError(400, `Insumo ${item.produtoCodigo} não está no catálogo de custos importado.`);
    }
    return { ...base, produtoCodigo: cat.codigo, descricao: cat.descricao, unidadeErp: cat.unidade };
  });

  return {
    ficha: {
      produtoCodigo: produto.codigo,
      nome: produto.descricao,
      rendimento: dados.rendimento,
      unidadeRendimento: dados.unidadeRendimento,
      observacoes: dados.observacoes || null,
      ativo: dados.ativo,
      ...Object.fromEntries(PCTS.map((k) => [k, dados[k] ?? null])),
      pctsAdicionais: adicionaisProprios,
    },
    itens,
  };
}

async function exigirProdutoSemFicha(empresaId, produtoCodigo, exceto) {
  const existente = await prisma.fichaTecnica.findFirst({
    where: { empresaId, produtoCodigo, ...(exceto ? { id: { not: exceto } } : {}) },
    select: { id: true },
  });
  if (existente) throw new HttpError(409, "Já existe uma ficha técnica para este produto.");
}

async function responderFicha(res, empresaId, id, status = 200) {
  const ficha = await buscarFichaDaEmpresa(empresaId, id);
  const [serializada] = await serializarFichas(empresaId, [ficha]);
  res.status(status).json(serializada);
}

router.post(
  "/fichas",
  asyncHandler(async (req, res) => {
    const empresaId = empresaIdDe(req);
    const { ficha, itens } = await prepararFicha(empresaId, fichaSchema.parse(req.body));
    await exigirProdutoSemFicha(empresaId, ficha.produtoCodigo);
    const criada = await prisma.fichaTecnica.create({
      data: { ...ficha, empresaId, itens: { create: itens } },
    });
    await responderFicha(res, empresaId, criada.id, 201);
  }),
);

router.put(
  "/fichas/:id",
  asyncHandler(async (req, res) => {
    const empresaId = empresaIdDe(req);
    const atual = await buscarFichaDaEmpresa(empresaId, req.params.id);
    const { ficha, itens } = await prepararFicha(empresaId, fichaSchema.parse(req.body));
    await exigirProdutoSemFicha(empresaId, ficha.produtoCodigo, atual.id);
    await prisma.$transaction([
      prisma.fichaTecnicaItem.deleteMany({ where: { fichaId: atual.id } }),
      prisma.fichaTecnica.update({
        where: { id: atual.id },
        data: { ...ficha, itens: { create: itens } },
      }),
    ]);
    await responderFicha(res, empresaId, atual.id);
  }),
);

router.delete(
  "/fichas/:id",
  asyncHandler(async (req, res) => {
    const empresaId = empresaIdDe(req);
    const ficha = await buscarFichaDaEmpresa(empresaId, req.params.id);
    const producoes = await prisma.fichaProducao.count({ where: { fichaId: ficha.id } });
    if (producoes > 0) {
      throw new HttpError(
        409,
        `Esta ficha tem ${producoes} ${producoes === 1 ? "produção registrada" : "produções registradas"} — desative-a em vez de excluir, para manter o histórico.`,
      );
    }
    await prisma.fichaTecnica.delete({ where: { id: ficha.id } });
    res.status(204).end();
  }),
);

// ── Produções ────────────────────────────────────────────────────────

const listaProducoesSchema = z.object({
  fichaId: z.string().trim().optional(),
  limite: z.coerce.number().int().min(1).max(500).optional().default(200),
});

router.get(
  "/producoes",
  asyncHandler(async (req, res) => {
    const empresaId = empresaIdDe(req);
    const { fichaId, limite } = listaProducoesSchema.parse(req.query);
    const producoes = await prisma.fichaProducao.findMany({
      where: { empresaId, ...(fichaId ? { fichaId } : {}) },
      orderBy: [{ data: "desc" }, { createdAt: "desc" }],
      take: limite,
    });
    res.json(producoes.map(resumoProducao));
  }),
);

router.get(
  "/producoes/:id",
  asyncHandler(async (req, res) => {
    const empresaId = empresaIdDe(req);
    const producao = await prisma.fichaProducao.findFirst({
      where: { id: req.params.id, empresaId },
      include: { itens: { orderBy: { ordem: "asc" } } },
    });
    if (!producao) throw new HttpError(404, "Produção não encontrada.");
    res.json({
      ...resumoProducao(producao),
      itens: producao.itens.map((i) => ({
        id: i.id,
        produtoCodigo: i.produtoCodigo,
        descricao: i.descricao,
        unidade: i.unidade,
        unidadeErp: i.unidadeErp,
        fatorConversao: num(i.fatorConversao),
        custoUnitario: num(i.custoUnitario),
        quantidadePrevista: num(i.quantidadePrevista),
        quantidadeReal: num(i.quantidadeReal),
      })),
    });
  }),
);

const producaoSchema = z.object({
  fichaId: z.string().trim().min(1),
  data: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Data inválida."),
  lotes: z.number().finite().positive("Informe quantos lotes foram produzidos.").max(1e6),
  quantidadeProduzida: z.number().finite().min(0).max(1e9),
  observacoes: z.string().max(5000).nullable().optional(),
  // Consumo real por insumo da ficha; insumo omitido = consumiu o previsto.
  itens: z
    .array(z.object({ fichaItemId: z.string().min(1), quantidadeReal: z.number().finite().min(0).max(1e9) }))
    .max(300)
    .optional()
    .default([]),
});

router.post(
  "/producoes",
  asyncHandler(async (req, res) => {
    const empresaId = empresaIdDe(req);
    const dados = producaoSchema.parse(req.body);
    const ficha = await buscarFichaDaEmpresa(empresaId, dados.fichaId);
    if (!ficha.ativo) throw new HttpError(409, "Ficha desativada — ative-a para registrar produção.");
    if (ficha.itens.length === 0) throw new HttpError(400, "A ficha não tem insumos.");

    const data = new Date(`${dados.data}T00:00:00Z`);
    if (Number.isNaN(data.getTime())) throw new HttpError(400, "Data inválida.");

    const reais = new Map(dados.itens.map((i) => [i.fichaItemId, i.quantidadeReal]));
    for (const id of reais.keys()) {
      if (!ficha.itens.some((i) => i.id === id)) {
        throw new HttpError(400, "Insumo não pertence a esta ficha — recarregue a tela.");
      }
    }

    const catalogo = await carregarCatalogo(
      empresaId,
      ficha.itens.map((i) => i.produtoCodigo),
    );

    let custoPrevisto = 0;
    let custoReal = 0;
    const itens = ficha.itens
      .slice()
      .sort((a, b) => a.ordem - b.ordem)
      .map((item, ordem) => {
        const fator = Number(item.fatorConversao);
        const custoUnitario =
          item.custoManual !== null
            ? Number(item.custoManual)
            : Number(catalogo.get(item.produtoCodigo)?.custo ?? 0);
        const quantidadePrevista = Number(item.quantidade) * dados.lotes;
        const quantidadeReal = reais.get(item.id) ?? quantidadePrevista;
        custoPrevisto += (quantidadePrevista / fator) * custoUnitario;
        custoReal += (quantidadeReal / fator) * custoUnitario;
        return {
          ordem,
          produtoCodigo: item.produtoCodigo,
          descricao: item.descricao,
          unidade: item.unidade,
          unidadeErp: item.unidadeErp,
          fatorConversao: fator,
          custoUnitario,
          quantidadePrevista,
          quantidadeReal,
        };
      });

    const producao = await prisma.fichaProducao.create({
      data: {
        empresaId,
        fichaId: ficha.id,
        produtoCodigo: ficha.produtoCodigo,
        nome: ficha.nome,
        data,
        lotes: dados.lotes,
        unidade: ficha.unidadeRendimento,
        quantidadePrevista: Number(ficha.rendimento) * dados.lotes,
        quantidadeProduzida: dados.quantidadeProduzida,
        custoPrevisto,
        custoReal,
        observacoes: dados.observacoes || null,
        usuarioId: req.auth.sub ?? null,
        itens: { create: itens },
      },
    });
    res.status(201).json(resumoProducao(producao));
  }),
);

router.delete(
  "/producoes/:id",
  asyncHandler(async (req, res) => {
    const empresaId = empresaIdDe(req);
    const { count } = await prisma.fichaProducao.deleteMany({ where: { id: req.params.id, empresaId } });
    if (count === 0) throw new HttpError(404, "Produção não encontrada.");
    res.status(204).end();
  }),
);

module.exports = router;
