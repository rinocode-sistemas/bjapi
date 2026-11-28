const { Router } = require("express");
const { z } = require("zod");
const prisma = require("../lib/prisma");
const { HttpError } = require("../lib/httpError");
const { asyncHandler } = require("../lib/asyncHandler");
const { authenticateApiToken, requireEscopo } = require("../middleware/apiTokenAuth");
const { unidadesDosPedidos, toPedidoExterno } = require("../lib/pedidoSerializer");
const { dispararEventoPedido, EVENTOS } = require("../lib/webhooks");
const catalogoRoutes = require("./apiExternaCatalogo.routes");
const configuracaoRoutes = require("./apiExternaConfiguracao.routes");
const { spec } = require("../docs/openapi");
const { gerarCollectionPostman } = require("../docs/postman");

// API externa (/api/v1) — consumida por ERPs/sistemas de terceiros com um
// ApiToken gerado no superadmin. Canal TOTALMENTE paralelo ao beijaflor:
// nada aqui envia pro beijaflor nem dispara sincronização com ele.
//
// Integridade: toda consulta é amarrada ao empresaId do token (nunca vindo
// da requisição) + chave única da própria tabela — ex.: pedido sempre por
// (empresaId, numero) — então um token nunca alcança dado de outra loja.
const router = Router();

// Documentação pública (antes da autenticação) — Swagger UI via CDN pra não
// adicionar dependência só pra isso.
router.get("/openapi.json", (_req, res) => res.json(spec));

// Collection do Postman gerada da mesma especificação — baixada como
// arquivo, com {{baseUrl}} já apontando pro servidor de onde veio (atrás
// de proxy, respeita o X-Forwarded-Proto/Host).
router.get("/postman.json", (req, res) => {
  const protocolo = String(req.headers["x-forwarded-proto"] ?? req.protocol).split(",")[0].trim();
  const host = String(req.headers["x-forwarded-host"] ?? req.get("host")).split(",")[0].trim();
  const collection = gerarCollectionPostman({ baseUrl: `${protocolo}://${host}/api` });
  res.setHeader("Content-Disposition", 'attachment; filename="BFStore-API.postman_collection.json"');
  res.json(collection);
});

router.get("/docs", (_req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>BFStore — API de integração</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
  <style>
    .bf-barra { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
      max-width: 1460px; margin: 0 auto; padding: 14px 20px; font-family: sans-serif; border-bottom: 1px solid #e5e7eb; }
    .bf-barra span { color: #3b4151; font-size: 14px; }
    .bf-barra a { display: inline-flex; align-items: center; gap: 8px; padding: 9px 16px; border-radius: 8px;
      background: #ff6c37; color: #fff; font-weight: 600; font-size: 14px; text-decoration: none; }
    .bf-barra a:hover { background: #e55a28; }
  </style>
</head>
<body>
  <div class="bf-barra">
    <span>Prefere testar no Postman? Baixe a collection com todos os endpoints e exemplos — é só preencher a variável <b>token</b>.</span>
    <a href="postman.json" download="BFStore-API.postman_collection.json">⬇ Baixar collection do Postman</a>
  </div>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js" crossorigin></script>
  <script>
    window.ui = SwaggerUIBundle({ url: "openapi.json", dom_id: "#swagger-ui", persistAuthorization: true });
  </script>
</body>
</html>`);
});

router.use(authenticateApiToken);

// Recebimento de catálogo (grupos, grade, produtos, pagamentos, cupons).
router.use(catalogoRoutes);

// Configurações básicas da loja (mesmos dados da tela "Configurações" do admin).
router.use(configuracaoRoutes);

const numeroParamSchema = z.coerce.number().int().positive();

async function buscarPedidoPorNumero(empresaId, numeroParam) {
  const numero = numeroParamSchema.parse(numeroParam);
  const pedido = await prisma.pedido.findUnique({
    where: { empresaId_numero: { empresaId, numero } },
    include: { itens: true, pagamentos: true },
  });
  if (!pedido) throw new HttpError(404, "Pedido não encontrado.");
  return pedido;
}

// Teste de conexão — confirma pra qual loja o token aponta e o que ele pode.
router.get(
  "/empresa",
  asyncHandler(async (req, res) => {
    const empresa = await prisma.empresa.findUnique({
      where: { id: req.apiToken.empresaId },
      select: { id: true, slug: true, nome: true, nomeLoja: true, cpfCnpj: true, origemCatalogo: true },
    });
    res.json({
      id: empresa.id,
      slug: empresa.slug,
      nome: empresa.nomeLoja || empresa.nome,
      cpfCnpj: empresa.cpfCnpj,
      origemCatalogo: empresa.origemCatalogo,
      escopos: req.apiToken.escopos,
    });
  }),
);

const STATUS = ["EM_PROCESSAMENTO", "ACEITO", "SEPARANDO", "EM_ROTA", "ENTREGUE", "CANCELADO"];
const LIMITE_PADRAO = 50;
const LIMITE_MAXIMO = 100;

const listarSchema = z.object({
  status: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(",").map((s) => s.trim().toUpperCase()) : undefined))
    .pipe(z.array(z.enum(STATUS)).optional()),
  // Só pedidos alterados a partir desta data/hora (ISO 8601) — pra
  // sincronização incremental do lado do ERP.
  atualizadoDesde: z.coerce.date().optional(),
  // Paginação por número crescente: devolve pedidos com numero > cursor.
  cursor: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().positive().max(LIMITE_MAXIMO).optional().default(LIMITE_PADRAO),
});

// Ordem CRESCENTE de número (ao contrário do painel) — o ERP consome os
// pedidos na ordem em que foram feitos e guarda o último número lido como
// cursor da próxima chamada.
router.get(
  "/pedidos",
  requireEscopo("pedidos:ler"),
  asyncHandler(async (req, res) => {
    const { status, atualizadoDesde, cursor, limit } = listarSchema.parse(req.query);
    const empresaId = req.apiToken.empresaId;

    const pedidos = await prisma.pedido.findMany({
      where: {
        empresaId,
        ...(status && { status: { in: status } }),
        ...(atualizadoDesde && { updatedAt: { gte: atualizadoDesde } }),
        ...(cursor != null && { numero: { gt: cursor } }),
      },
      include: { itens: true, pagamentos: true },
      orderBy: { numero: "asc" },
      take: limit + 1,
    });

    const temMais = pedidos.length > limit;
    const pagina = temMais ? pedidos.slice(0, limit) : pedidos;
    const unidades = await unidadesDosPedidos(empresaId, pagina);

    res.json({
      itens: pagina.map((p) => toPedidoExterno(p, unidades)),
      proximoCursor: temMais ? pagina[pagina.length - 1].numero : null,
    });
  }),
);

router.get(
  "/pedidos/:numero",
  requireEscopo("pedidos:ler"),
  asyncHandler(async (req, res) => {
    const empresaId = req.apiToken.empresaId;
    const pedido = await buscarPedidoPorNumero(empresaId, req.params.numero);
    const unidades = await unidadesDosPedidos(empresaId, [pedido]);
    res.json(toPedidoExterno(pedido, unidades));
  }),
);

// De onde cada status pode partir pela API externa — fluxo completo
// (diferente do painel, que só aceita/recusa manualmente). ENTREGUE e
// CANCELADO são finais.
const TRANSICOES_API = {
  ACEITO: ["EM_PROCESSAMENTO"],
  SEPARANDO: ["ACEITO"],
  EM_ROTA: ["ACEITO", "SEPARANDO"],
  ENTREGUE: ["ACEITO", "SEPARANDO", "EM_ROTA"],
  CANCELADO: ["EM_PROCESSAMENTO", "ACEITO", "SEPARANDO", "EM_ROTA"],
};

const statusSchema = z.object({
  status: z.enum(Object.keys(TRANSICOES_API)),
});

router.patch(
  "/pedidos/:numero/status",
  requireEscopo("pedidos:status"),
  asyncHandler(async (req, res) => {
    const { status } = statusSchema.parse(req.body);
    const empresaId = req.apiToken.empresaId;
    const numero = numeroParamSchema.parse(req.params.numero);

    // Mesmo status de novo = idempotente (ERP reenviando após timeout não
    // deve receber erro).
    const atual = await buscarPedidoPorNumero(empresaId, numero);
    if (atual.status !== status) {
      // Atualização condicional e atômica: só muda se o status no banco
      // ainda for um dos permitidos — duas chamadas simultâneas (ou o
      // lojista mexendo no painel ao mesmo tempo) não conseguem passar as
      // duas pela validação.
      const { count } = await prisma.pedido.updateMany({
        where: { empresaId, numero, status: { in: TRANSICOES_API[status] } },
        data: { status },
      });
      if (count === 0) {
        const agora = await prisma.pedido.findUnique({
          where: { empresaId_numero: { empresaId, numero } },
          select: { status: true },
        });
        if (agora?.status !== status) {
          throw new HttpError(409, `Não é possível mudar de "${agora?.status}" para "${status}".`);
        }
      } else {
        // Avisa as OUTRAS integrações da loja — quem fez a mudança já sabe.
        dispararEventoPedido(empresaId, EVENTOS.PEDIDO_STATUS_ALTERADO, atual.id, {
          excetoTokenId: req.apiToken.id,
        });
      }
    }

    const pedido = await buscarPedidoPorNumero(empresaId, numero);
    const unidades = await unidadesDosPedidos(empresaId, [pedido]);
    res.json(toPedidoExterno(pedido, unidades));
  }),
);

module.exports = router;
