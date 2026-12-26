const { Router } = require("express");
const { z } = require("zod");
const prisma = require("../lib/prisma");
const { HttpError } = require("../lib/httpError");
const { asyncHandler } = require("../lib/asyncHandler");
const { authenticate, requireRole } = require("../middleware/auth");
const {
  QUANTIDADE_ATACADO_MAXIMA,
  carregarTabelaAtivaDaEmpresa,
  precosDaVitrine,
  quantidadeMinimaAtacado,
  resolverPrecoProduto,
} = require("../lib/precoResolver");
const { imagemValida } = require("../lib/imagemProduto");
const { sanitizarHtml, paraTextoPuro } = require("../lib/sanitizarHtml");
const { carregarNotasProdutos, notaDoProduto } = require("../lib/avaliacaoProduto");
const { carregarGradesDosProdutos } = require("../lib/gradeProduto");
const { compararGrupos } = require("../lib/ordemGrupos");
const { paginarPorOrdemDosGrupos } = require("../lib/paginacaoVitrine");

const router = Router();

// Nomes de grupos que o admin marcou como indisponíveis (switch "Disponível"
// da tela Grupos de produtos) — usado para excluir esses produtos de toda
// exposição pública, no mesmo espírito do Produto.usaNoSite.
async function carregarGruposIndisponiveis(empresaId) {
  const grupos = await prisma.grupoProduto.findMany({
    where: { empresaId, disponivel: false },
    select: { nome: true },
  });
  return grupos.map((g) => g.nome);
}

// Opcionais por GRUPO (CategoriaOpcionalGrupo/ItemOpcionalGrupo) — sistema
// novo, cadastrado localmente pelo lojista, independente de
// ProdutoModoDeServir e nunca tocado pela sincronização com o ERP. Carrega
// uma vez por grupoNome e reaplica a todos os produtos que compartilham o
// grupo — é a própria premissa da feature (todo produto do grupo herda as
// mesmas categorias/itens).
async function carregarOpcionaisGrupoPorNome(empresaId, gruposNomes) {
  const mapa = new Map();
  if (gruposNomes.length === 0) return mapa;

  const grupos = await prisma.grupoProduto.findMany({
    where: { empresaId, nome: { in: gruposNomes } },
    select: { id: true, nome: true },
  });
  if (grupos.length === 0) return mapa;

  const categorias = await prisma.categoriaOpcionalGrupo.findMany({
    where: { empresaId, grupoProdutoId: { in: grupos.map((g) => g.id) } },
    orderBy: [{ ordem: "asc" }, { nome: "asc" }],
    include: { itens: { where: { ativo: true }, orderBy: [{ ordem: "asc" }, { nome: "asc" }] } },
  });

  const categoriasPorGrupoId = new Map();
  for (const categoria of categorias) {
    if (categoria.itens.length === 0) continue; // categoria sem item ativo não aparece na loja
    const lista = categoriasPorGrupoId.get(categoria.grupoProdutoId) ?? [];
    lista.push({
      id: categoria.id,
      nome: categoria.nome,
      minimo: categoria.minimo,
      maximo: categoria.maximo,
      itens: categoria.itens.map((item) => ({
        id: item.id,
        nome: item.nome,
        valorAdicional: item.valorAdicional.toString(),
      })),
    });
    categoriasPorGrupoId.set(categoria.grupoProdutoId, lista);
  }

  for (const grupo of grupos) {
    mapa.set(grupo.nome, categoriasPorGrupoId.get(grupo.id) ?? []);
  }
  return mapa;
}

// Pública — grupos (categorias) distintos entre os produtos visíveis no site
// dessa loja. Usado para montar a navegação de categorias do storefront sem
// precisar listar produtos inteiros no client.
router.get(
  "/publico/:slug/grupos",
  asyncHandler(async (req, res) => {
    const empresa = await prisma.empresa.findUnique({
      where: { slug: req.params.slug },
      select: { id: true, ativo: true },
    });
    if (!empresa || !empresa.ativo) throw new HttpError(404, "Loja não encontrada.");

    const gruposIndisponiveis = await carregarGruposIndisponiveis(empresa.id);

    const [grupos, ordens] = await Promise.all([
      prisma.produto.findMany({
        where: {
          empresaId: empresa.id,
          ativo: true,
          usaNoSite: true,
          grupoNome: { not: null, notIn: gruposIndisponiveis },
        },
        distinct: ["grupoNome"],
        select: { grupoNome: true },
      }),
      // Ordem definida pelo lojista no admin (GrupoProduto.ordem) — grupo sem
      // ordem segue em ordem alfabética depois dos ordenados.
      prisma.grupoProduto.findMany({
        where: { empresaId: empresa.id, ordem: { not: null } },
        select: { nome: true, ordem: true },
      }),
    ]);
    const ordemPorNome = new Map(ordens.map((g) => [g.nome, g.ordem]));

    res.json(
      grupos
        .map((g) => g.grupoNome)
        .filter(Boolean)
        .map((nome) => ({ nome, ordem: ordemPorNome.get(nome) ?? null }))
        .sort(compararGrupos)
        .map((g) => g.nome),
    );
  }),
);

const OFERTAS_LIMITE = 12;

// Pública — produtos em destaque (`Destaque: true` vindo do ERP) ou com
// preço promocional cadastrado, para o carrossel "Ofertas imperdíveis" do
// storefront. Destaque tem prioridade no selo mostrado ("Só hoje"); os
// demais entram como desconto ("Descontos imperdíveis") — não existe regra
// de frete grátis por produto, então esse selo nunca aparece aqui.
router.get(
  "/publico/:slug/ofertas",
  asyncHandler(async (req, res) => {
    const empresa = await prisma.empresa.findUnique({ where: { slug: req.params.slug } });
    if (!empresa || !empresa.ativo) throw new HttpError(404, "Loja não encontrada.");

    const tabelaAtiva = await carregarTabelaAtivaDaEmpresa(prisma, empresa);
    const gruposIndisponiveis = await carregarGruposIndisponiveis(empresa.id);

    const produtos = await prisma.produto.findMany({
      where: {
        empresaId: empresa.id,
        ativo: true,
        usaNoSite: true,
        // Produto sem grupo (grupoNome null) nunca é afetado pelo filtro de
        // grupo indisponível — "notIn" sozinho excluiria nulls também, já
        // que NULL NOT IN (...) nunca é verdadeiro em SQL.
        ...(gruposIndisponiveis.length > 0
          ? { OR: [{ grupoNome: null }, { grupoNome: { notIn: gruposIndisponiveis } }] }
          : {}),
        AND: { OR: [{ destaque: true }, { precoPromocional: { gt: 0 } }] },
      },
      orderBy: [{ destaque: "desc" }, { descricao: "asc" }],
      take: OFERTAS_LIMITE,
    });

    res.json(
      produtos.map((produto) => {
        const { precoFinal, atacado } = precosDaVitrine(produto, tabelaAtiva);
        return {
          codigo: produto.codigo,
          descricao: produto.descricao,
          imagem: imagemValida(produto.imagem1) ?? imagemValida(produto.imagem2) ?? imagemValida(produto.imagem3),
          precoNormal: produto.precoNormal.toString(),
          precoFinal: precoFinal.toString(),
          temDesconto: Number(precoFinal) < Number(produto.precoNormal),
          destaque: produto.destaque,
          atacado,
        };
      }),
    );
  }),
);

const PRODUTOS_PAGINA_PADRAO = 20;
const PRODUTOS_PAGINA_MAXIMA = 40;

// Pública — lista paginada (scroll infinito) de todos os produtos visíveis
// no site dessa loja, na mesma lógica de preço do admin
// (resolverPrecoProduto). Paginação por cursor (ver
// paginarPorOrdemDosGrupos) em vez de offset/página, para não degradar
// conforme a loja cresce.
router.get(
  "/publico/:slug/produtos",
  asyncHandler(async (req, res) => {
    const empresa = await prisma.empresa.findUnique({ where: { slug: req.params.slug } });
    if (!empresa || !empresa.ativo) throw new HttpError(404, "Loja não encontrada.");

    const tabelaAtiva = await carregarTabelaAtivaDaEmpresa(prisma, empresa);
    const gruposIndisponiveis = await carregarGruposIndisponiveis(empresa.id);

    const limiteQuery = Number(req.query.limit);
    const limite =
      Number.isInteger(limiteQuery) && limiteQuery > 0 && limiteQuery <= PRODUTOS_PAGINA_MAXIMA
        ? limiteQuery
        : PRODUTOS_PAGINA_PADRAO;

    const grupo = typeof req.query.grupo === "string" && req.query.grupo.trim() ? req.query.grupo.trim() : null;
    const busca = typeof req.query.busca === "string" && req.query.busca.trim() ? req.query.busca.trim() : null;

    // Lista fechada de códigos (ex.: favoritos salvos no dispositivo) — sem
    // paginação por cursor, o cliente já sabe exatamente quais produtos quer.
    const codigos =
      typeof req.query.codigos === "string" && req.query.codigos.trim()
        ? req.query.codigos
            .split(",")
            .map((c) => Number(c.trim()))
            .filter((c) => Number.isInteger(c))
        : null;

    const filtroBase = {
      empresaId: empresa.id,
      ativo: true,
      usaNoSite: true,
      // Comparação sem diferenciar maiúsculas/minúsculas: o grupo mostrado
      // no client vem normalizado (capitalizarInicial), mas o valor salvo
      // é exatamente como veio do ERP.
      ...(grupo ? { grupoNome: { equals: grupo, mode: "insensitive" } } : {}),
      ...(busca ? { descricao: { contains: busca, mode: "insensitive" } } : {}),
      ...(codigos ? { codigo: { in: codigos } } : {}),
      // Mesma ressalva do endpoint de ofertas: grupoNome null nunca deve
      // ser excluído pelo notIn.
      ...(gruposIndisponiveis.length > 0
        ? { OR: [{ grupoNome: null }, { grupoNome: { notIn: gruposIndisponiveis } }] }
        : {}),
    };

    let pagina;
    let proximoCursor = null;
    if (codigos) {
      pagina = await prisma.produto.findMany({ where: filtroBase, orderBy: { codigo: "asc" } });
    } else {
      ({ pagina, proximoCursor } = await paginarPorOrdemDosGrupos({
        empresaId: empresa.id,
        filtroBase,
        gruposIndisponiveis,
        cursor: typeof req.query.cursor === "string" ? req.query.cursor : null,
        limite,
        umGrupoSo: Boolean(grupo),
      }));
    }
    const mapaNotas = await carregarNotasProdutos(
      prisma,
      empresa.id,
      pagina.map((p) => p.codigo),
    );

    // Opcionais só custam a query quando a busca é por uma lista fechada de
    // códigos (carrinho/favoritos) — a navegação normal (scroll infinito) não
    // precisa disso e não paga esse custo extra por página.
    const mapaOpcionais = new Map();
    let mapaOpcionaisGrupo = new Map();
    let mapaGrades = new Map();
    if (codigos) {
      mapaGrades = await carregarGradesDosProdutos(
        prisma,
        empresa,
        pagina.map((p) => p.id),
      );
      const modosDeServir = await prisma.produtoModoDeServir.findMany({
        where: { empresaId: empresa.id, produtoCodigo: { in: pagina.map((p) => p.codigo) } },
        orderBy: { descricao: "asc" },
      });
      for (const modo of modosDeServir) {
        const lista = mapaOpcionais.get(modo.produtoCodigo) ?? [];
        lista.push({ id: modo.idErp, descricao: modo.descricao, valorAdicional: modo.valorAdicional.toString() });
        mapaOpcionais.set(modo.produtoCodigo, lista);
      }

      const gruposNomes = [...new Set(pagina.map((p) => p.grupoNome).filter(Boolean))];
      mapaOpcionaisGrupo = await carregarOpcionaisGrupoPorNome(empresa.id, gruposNomes);
    }

    res.json({
      itens: pagina.map((produto) => {
        const { precoFinal, atacado } = precosDaVitrine(produto, tabelaAtiva);
        return {
          codigo: produto.codigo,
          descricao: produto.descricao,
          grupoNome: produto.grupoNome,
          resumo:
            typeof produto.informacoes === "string" && produto.informacoes.trim()
              ? paraTextoPuro(produto.informacoes).slice(0, 140) || null
              : null,
          imagem:
            imagemValida(produto.imagem1) ?? imagemValida(produto.imagem2) ?? imagemValida(produto.imagem3),
          precoNormal: produto.precoNormal.toString(),
          precoFinal: precoFinal.toString(),
          temDesconto: Number(precoFinal) < Number(produto.precoNormal),
          rating: notaDoProduto(mapaNotas, produto.codigo),
          // Só considera esgotado quando a empresa efetivamente controla
          // estoque pelo ERP (Empresa.controlaEstoque) — senão saldo
          // zero/negativo não impede a venda.
          esgotado: empresa.controlaEstoque === true && Number(produto.saldo) <= 0,
          opcionais: mapaOpcionais.get(produto.codigo) ?? [],
          opcionaisGrupo: produto.grupoNome ? mapaOpcionaisGrupo.get(produto.grupoNome) ?? [] : [],
          // Variações (tamanho/cor) — mesma regra dos opcionais: só na busca
          // por lista fechada de códigos (carrinho/favoritos).
          grade: mapaGrades.get(produto.id) ?? [],
          // Preço de atacado "a partir de N" — null = o precoFinal vale para qualquer quantidade.
          atacado,
        };
      }),
      proximoCursor,
    });
  }),
);

// Pública — detalhe de um produto para a página `/product/:codigo` do
// storefront. Carrega as 3 imagens (filtradas de placeholder) e sanitiza a
// descrição vinda do ERP antes de expor — pode conter HTML básico.
router.get(
  "/publico/:slug/produtos/:codigo",
  asyncHandler(async (req, res) => {
    const codigo = Number(req.params.codigo);
    if (!Number.isInteger(codigo)) throw new HttpError(400, "Código de produto inválido.");

    const empresa = await prisma.empresa.findUnique({ where: { slug: req.params.slug } });
    if (!empresa || !empresa.ativo) throw new HttpError(404, "Loja não encontrada.");

    const produto = await prisma.produto.findUnique({
      where: { empresaId_codigo: { empresaId: empresa.id, codigo } },
    });
    if (!produto || !produto.ativo || !produto.usaNoSite) {
      throw new HttpError(404, "Produto não encontrado.");
    }

    if (produto.grupoNome) {
      const grupo = await prisma.grupoProduto.findUnique({
        where: { empresaId_nome: { empresaId: empresa.id, nome: produto.grupoNome } },
        select: { disponivel: true },
      });
      if (grupo && !grupo.disponivel) throw new HttpError(404, "Produto não encontrado.");
    }

    const tabelaAtiva = await carregarTabelaAtivaDaEmpresa(prisma, empresa);
    const { precoFinal, atacado } = precosDaVitrine(produto, tabelaAtiva);
    const informacoesHtml =
      typeof produto.informacoes === "string" && produto.informacoes.trim()
        ? sanitizarHtml(produto.informacoes)
        : null;

    const modosDeServir = await prisma.produtoModoDeServir.findMany({
      where: { empresaId: empresa.id, produtoCodigo: produto.codigo },
      orderBy: { descricao: "asc" },
    });

    const mapaOpcionaisGrupo = produto.grupoNome
      ? await carregarOpcionaisGrupoPorNome(empresa.id, [produto.grupoNome])
      : new Map();
    const mapaGrades = await carregarGradesDosProdutos(prisma, empresa, [produto.id]);

    res.json({
      codigo: produto.codigo,
      descricao: produto.descricao,
      grupoNome: produto.grupoNome,
      informacoesHtml,
      imagens: [produto.imagem1, produto.imagem2, produto.imagem3].map(imagemValida).filter(Boolean),
      precoNormal: produto.precoNormal.toString(),
      precoFinal: precoFinal.toString(),
      temDesconto: Number(precoFinal) < Number(produto.precoNormal),
      destaque: produto.destaque,
      esgotado: empresa.controlaEstoque === true && Number(produto.saldo) <= 0,
      opcionais: modosDeServir.map((m) => ({
        id: m.idErp,
        descricao: m.descricao,
        valorAdicional: m.valorAdicional.toString(),
      })),
      opcionaisGrupo: produto.grupoNome ? mapaOpcionaisGrupo.get(produto.grupoNome) ?? [] : [],
      // Variações (tamanho/cor) — vazio = produto sem grade.
      grade: mapaGrades.get(produto.id) ?? [],
      // Preço de atacado "a partir de N" — null = o precoFinal vale para qualquer quantidade.
      atacado,
    });
  }),
);

const RELACIONADOS_LIMITE_PADRAO = 4;
const RELACIONADOS_LIMITE_MAXIMO = 12;
const RELACIONADOS_POOL = 50;

// Pública — produtos aleatórios do mesmo grupo (categoria), para a seção
// "Você também pode gostar" da página de detalhe. Amostra um lote (até
// RELACIONADOS_POOL) e embaralha em memória — evita ORDER BY random() do
// Postgres, que faz sequential scan mesmo em conjuntos pequenos.
router.get(
  "/publico/:slug/relacionados",
  asyncHandler(async (req, res) => {
    const empresa = await prisma.empresa.findUnique({ where: { slug: req.params.slug } });
    if (!empresa || !empresa.ativo) throw new HttpError(404, "Loja não encontrada.");

    const grupo = typeof req.query.grupo === "string" && req.query.grupo.trim() ? req.query.grupo.trim() : null;
    if (!grupo) {
      res.json([]);
      return;
    }

    // Mesma comparação insensitive usada logo abaixo pra filtrar os produtos
    // do grupo — "grupo" vem do client, que pode ter normalizado o texto.
    const grupoRow = await prisma.grupoProduto.findFirst({
      where: { empresaId: empresa.id, nome: { equals: grupo, mode: "insensitive" } },
      select: { disponivel: true },
    });
    if (grupoRow && !grupoRow.disponivel) {
      res.json([]);
      return;
    }

    const excluirCodigo = Number(req.query.excluir);
    const limiteQuery = Number(req.query.limit);
    const limite =
      Number.isInteger(limiteQuery) && limiteQuery > 0 && limiteQuery <= RELACIONADOS_LIMITE_MAXIMO
        ? limiteQuery
        : RELACIONADOS_LIMITE_PADRAO;

    const tabelaAtiva = await carregarTabelaAtivaDaEmpresa(prisma, empresa);

    const candidatos = await prisma.produto.findMany({
      where: {
        empresaId: empresa.id,
        ativo: true,
        usaNoSite: true,
        grupoNome: { equals: grupo, mode: "insensitive" },
        ...(Number.isInteger(excluirCodigo) ? { codigo: { not: excluirCodigo } } : {}),
      },
      take: RELACIONADOS_POOL,
    });

    for (let i = candidatos.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [candidatos[i], candidatos[j]] = [candidatos[j], candidatos[i]];
    }

    res.json(
      candidatos.slice(0, limite).map((produto) => {
        const { precoFinal, atacado } = precosDaVitrine(produto, tabelaAtiva);
        return {
          codigo: produto.codigo,
          descricao: produto.descricao,
          resumo:
            typeof produto.informacoes === "string" && produto.informacoes.trim()
              ? paraTextoPuro(produto.informacoes).slice(0, 140) || null
              : null,
          imagem:
            imagemValida(produto.imagem1) ?? imagemValida(produto.imagem2) ?? imagemValida(produto.imagem3),
          precoNormal: produto.precoNormal.toString(),
          precoFinal: precoFinal.toString(),
          temDesconto: Number(precoFinal) < Number(produto.precoNormal),
          atacado,
        };
      }),
    );
  }),
);

router.use(authenticate, requireRole("ADM"));

async function getEmpresaDoUsuario(req) {
  const empresa = await prisma.empresa.findUnique({ where: { id: req.auth.empresaId } });
  if (!empresa) throw new HttpError(404, "Empresa não encontrada.");
  return empresa;
}

function toPublicProduto(produto, tabelaAtiva, porQuantidade) {
  const { precoFinal, origemPreco, tabelaDescricao } = resolverPrecoProduto(produto, tabelaAtiva);
  return {
    codigo: produto.codigo,
    descricao: produto.descricao,
    codigoBarras: produto.codigoBarras,
    codigoOriginal: produto.codigoOriginal,
    codigoFabricante: produto.codigoFabricante,
    unidade: produto.unidade,
    grupoNome: produto.grupoNome,
    informacoes: produto.informacoes,
    precoUnitario: produto.precoUnitario.toString(),
    precoNormal: produto.precoNormal.toString(),
    precoPromocional: produto.precoPromocional.toString(),
    precoFinal: precoFinal.toString(),
    origemPreco,
    tabelaDescricao,
    custoUnitario: produto.custoUnitario.toString(),
    porcDescontoMaximo: produto.porcDescontoMaximo.toString(),
    saldo: produto.saldo.toString(),
    peso: produto.peso.toString(),
    tara: produto.tara.toString(),
    ativo: produto.ativo,
    usaNoSite: produto.usaNoSite,
    imagens: [produto.imagem1, produto.imagem2, produto.imagem3].map(imagemValida).filter(Boolean),
    // Quantidade de atacado: o preço da tabela só a partir dela — null = qualquer
    // quantidade. Com a opção da loja desligada vai null, mas a gravada no
    // produto continua no banco e volta a valer se ela for ligada de novo.
    multiploVenda: quantidadeMinimaAtacado(produto, porQuantidade),
  };
}

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const empresa = await getEmpresaDoUsuario(req);
    const tabelaAtiva = await carregarTabelaAtivaDaEmpresa(prisma, empresa);

    const produtos = await prisma.produto.findMany({
      where: { empresaId: req.auth.empresaId },
      orderBy: { descricao: "asc" },
    });
    res.json(
      produtos.map((p) => toPublicProduto(p, tabelaAtiva, empresa.tabelaDePrecoPorQuantidade)),
    );
  }),
);

router.patch(
  "/:codigo",
  asyncHandler(async (req, res) => {
    const codigo = Number(req.params.codigo);
    if (!Number.isInteger(codigo)) throw new HttpError(400, "Código de produto inválido.");

    const { usaNoSite, multiploVenda } = z
      .object({
        usaNoSite: z.boolean().optional(),
        // Quantidade de atacado (a partir de N vale o preço da tabela) — null
        // (ou 1) = a tabela vale para qualquer quantidade.
        multiploVenda: z
          .number()
          .int("A quantidade de atacado precisa ser um número inteiro.")
          .min(1, "A quantidade de atacado precisa ser maior que zero.")
          .max(
            QUANTIDADE_ATACADO_MAXIMA,
            `A quantidade de atacado pode ir no máximo até ${QUANTIDADE_ATACADO_MAXIMA}.`,
          )
          .nullable()
          .optional(),
      })
      .refine((d) => d.usaNoSite !== undefined || d.multiploVenda !== undefined, {
        message: "Nada para atualizar.",
      })
      .parse(req.body);
    const produto = await prisma.produto.findUnique({
      where: { empresaId_codigo: { empresaId: req.auth.empresaId, codigo } },
    });
    if (!produto) throw new HttpError(404, "Produto não encontrado.");

    const atualizado = await prisma.produto.update({
      where: { id: produto.id },
      data: {
        ...(usaNoSite !== undefined ? { usaNoSite } : {}),
        // 1 é o mesmo que sem regra — grava null.
        ...(multiploVenda !== undefined
          ? { multiploVenda: multiploVenda != null && multiploVenda > 1 ? multiploVenda : null }
          : {}),
      },
    });

    const empresa = await getEmpresaDoUsuario(req);
    const tabelaAtiva = await carregarTabelaAtivaDaEmpresa(prisma, empresa);
    res.json(toPublicProduto(atualizado, tabelaAtiva, empresa.tabelaDePrecoPorQuantidade));
  }),
);

module.exports = router;
