// Especificação OpenAPI da API externa (/api/v1) — servida em
// /api/v1/openapi.json e renderizada (Swagger UI) em /api/v1/docs.
// Manter em sincronia com routes/apiExterna.routes.js e
// routes/apiExternaCatalogo.routes.js.
const { API_ESCOPOS } = require("../lib/apiEscopos");

const ref = (nome) => ({ $ref: `#/components/schemas/${nome}` });
const json = (schema, example) => ({ "application/json": { schema, ...(example ? { example } : {}) } });

const SEGURANCA = [{ bearerAuth: [] }];

const R401 = {
  description:
    'Token ausente, inválido, revogado ou expirado. Envie o header `Authorization: Bearer <token>` (no Swagger: botão **Authorize**).',
  content: json(ref("Erro"), {
    message: 'Token de API não informado. Envie o header "Authorization: Bearer <seu token bjk_...>".',
  }),
};
const R403 = {
  description: "O token não tem a permissão (escopo) exigida pelo endpoint, ou a loja está inativa.",
  content: json(ref("Erro"), { message: 'Este token não tem a permissão "pedidos:ler".' }),
};
const R422_LOTE = {
  description: "Nenhum item do lote foi aceito — o motivo de cada um vem em `rejeitados`.",
  content: json(ref("ResultadoLote"), {
    message: "Nenhum item foi aceito — veja o motivo de cada um em rejeitados.",
    recebidos: 1,
    criados: 0,
    atualizados: 0,
    rejeitados: [
      { indice: 0, id: 3, erros: ["grupoId 9 não existe nesta loja — envie o grupo antes (PUT /v1/grupos)."] },
    ],
  }),
};
const R400 = { description: "Corpo ou parâmetros inválidos.", content: json(ref("Erro")) };
const R409_CATALOGO = {
  description: "A loja não está configurada pra receber catálogo pela API (catálogo gerenciado pelo beijaflor ERP).",
  content: json(ref("Erro")),
};

function descricaoComPermissao(escopo, texto) {
  return `🔐 **Requer token** com a permissão \`${escopo}\`.\n\n${texto}`;
}

function lote(schemaItem, maxItens) {
  return {
    type: "object",
    required: ["itens"],
    properties: { itens: { type: "array", minItems: 1, maxItems: maxItens, items: ref(schemaItem) } },
  };
}

function rotaEnvioLote({ tag, resumo, descricao, schemaItem, maxItens, escopo, exemplo }) {
  return {
    put: {
      tags: [tag],
      summary: resumo,
      security: SEGURANCA,
      description: descricaoComPermissao(
        escopo,
        `${descricao}\n\nUpsert em lote pela chave do item: cria o que não existe, atualiza o que existe. Reenviar o mesmo lote é seguro (idempotente). Cada item é validado e gravado de forma independente e atômica — os rejeitados voltam em \`rejeitados\` com o motivo, sem impedir os demais. Resposta **200** se ao menos um item entrou; **422** se nenhum entrou. Para remover, envie \`ativo: false\` (não há exclusão física, pra preservar o histórico dos pedidos). Máximo de ${maxItens} itens por envio.`,
      ),
      requestBody: { required: true, content: json(lote(schemaItem, maxItens), exemplo) },
      responses: {
        200: {
          description: "Ao menos um item foi aceito. Os que não entraram vêm em `rejeitados` com o motivo.",
          content: json(ref("ResultadoLote")),
        },
        422: R422_LOTE,
        400: R400,
        401: R401,
        403: R403,
        409: R409_CATALOGO,
      },
    },
  };
}

const STATUS_PEDIDO = ["EM_PROCESSAMENTO", "ACEITO", "SEPARANDO", "EM_ROTA", "ENTREGUE", "CANCELADO"];
const id = (descricao) => ({ type: "integer", format: "int32", minimum: 1, description: descricao });
const decimal = (exemplo = "21.00") => ({
  oneOf: [{ type: "string", pattern: "^\\d+(\\.\\d+)?$" }, { type: "number", minimum: 0 }],
  example: exemplo,
});
const dinheiroSaida = { type: "string", example: "21.00" };

const spec = {
  openapi: "3.0.3",
  info: {
    title: "BFStore — API de integração para ERPs",
    version: "1.0.0",
    description: [
      "API para ERPs e sistemas de terceiros consultarem pedidos e enviarem o catálogo de uma loja BFStore.",
      "",
      "📥 **[Baixar collection do Postman](postman.json)** — todos os endpoints com exemplos prontos; é só preencher a variável `token`.",
      "",
      "## 🔐 Como autenticar (obrigatório em todos os endpoints)",
      "",
      "Toda requisição precisa do **token de API** da loja no header `Authorization`, no formato **Bearer**:",
      "",
      "```",
      "Authorization: Bearer bjk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "```",
      "",
      "**Testando por aqui (Swagger):** clique no botão **Authorize** 🔓 (canto superior direito), cole **só o token** (sem a palavra `Bearer`) e confirme. A partir daí todas as chamadas do \"Try it out\" já vão com o header.",
      "",
      "**Exemplo com curl:**",
      "",
      "```",
      "curl -H \"Authorization: Bearer bjk_SEU_TOKEN\" https://SEU_SERVIDOR/api/v1/empresa",
      "```",
      "",
      "Sem o header (ou com token inválido/expirado/revogado) a resposta é **401**. Com token válido mas sem a permissão do endpoint, **403**.",
      "",
      "O token é gerado pelo administrador da plataforma, pertence a **uma única loja** e tem permissões e validade próprias. Ele é exibido uma única vez, na criação — guarde em local seguro. Se vazar, peça a revogação e um novo token. Use `GET /v1/empresa` pra testar.",
      "",
      "## Permissões (escopos)",
      ...API_ESCOPOS.map((e) => `- \`${e.codigo}\` — ${e.descricao}`),
      "",
      "## Integridade dos dados",
      "- Toda chave (`id`) é **numérica (inteiro positivo)** e é a chave primária do registro no seu ERP — dentro da loja, o mesmo `id` sempre atualiza o mesmo registro.",
      "- Referências são validadas: produto só é aceito se o `grupoId` existir; variação da grade, se `tamanhoId`/`corId` existirem; `sku` é único na loja.",
      "- Por isso a ordem de envio é: **grupos, tamanhos, cores e formas de pagamento → produtos**.",
      "- Cada item do lote é gravado de forma atômica (produto + grade juntos, ou nada).",
      "- Pedidos são identificados pelo `numero` (sequencial por loja).",
      "",
      "## Webhooks",
      "Se a loja configurar uma URL de webhook no seu token, a BFStore faz `POST` nessa URL a cada evento de pedido — não é preciso ficar consultando `/v1/pedidos` (mas a consulta continua disponível como redundância).",
      "",
      "| Evento | Quando |",
      "|---|---|",
      "| `pedido.criado` | Cliente finalizou um pedido na loja. |",
      "| `pedido.status_alterado` | O status mudou (pelo painel da loja ou por outra integração — mudanças feitas pelo próprio token não geram evento pra ele). |",
      "| `teste` | Disparado manualmente pelo administrador pra validar a URL. |",
      "",
      "Corpo (`application/json`) — veja o schema **WebhookEvento**:",
      "",
      "```json",
      '{ "id": "cm3x...", "evento": "pedido.criado", "criadoEm": "2026-11-26T15:30:00.000Z", "dados": { "numero": 42, "status": "ACEITO", "...": "pedido completo" } }',
      "```",
      "",
      "Headers enviados: `X-BFStore-Evento`, `X-BFStore-Entrega` (= `id`) e `X-BFStore-Assinatura: t=<unix>,v1=<hex>`.",
      "",
      "**Validando a assinatura:** `v1` é o HMAC-SHA256, em hexadecimal, de `\"<t>.<corpo bruto>\"` usando o segredo do webhook (`whsec_...`, entregue junto com a configuração). Rejeite se não bater ou se `t` for muito antigo (ex.: > 5 min).",
      "",
      "**Entrega:** responda qualquer `2xx` em até 10s. Outra resposta (ou timeout) gera nova tentativa com espera crescente (1min, 5min, 15min, 1h, 3h, 6h, 12h, 24h). A entrega é \"pelo menos uma vez\": use o `id` pra descartar duplicatas.",
      "",
      "## Convenções",
      "- JSON em UTF-8, campos em camelCase.",
      "- Valores monetários e quantidades: string decimal com ponto (`\"21.00\"`, `\"0.250\"`) ou número. Nas respostas, sempre string.",
      "- Datas em ISO 8601 (`2026-11-26T15:30:00.000Z`).",
      "- Erros sempre no formato `{ \"message\": \"...\", \"issues\": [...] }`.",
    ].join("\n"),
  },
  servers: [{ url: "/api", description: "Este servidor" }],
  security: SEGURANCA,
  tags: [
    { name: "Conexão", description: "Teste do token." },
    {
      name: "Loja",
      description:
        "Configurações básicas da loja — os mesmos dados da tela Configurações do painel (nome, horários, contato, operação, aparência).",
    },
    { name: "Pedidos", description: "Consulta e acompanhamento de pedidos feitos na loja." },
    { name: "Catálogo", description: "Envio de grupos, grade (tamanhos/cores) e produtos." },
    { name: "Pagamentos", description: "Envio de formas de pagamento." },
    { name: "Cupons", description: "Envio de cupons de desconto." },
  ],
  paths: {
    "/v1/empresa": {
      get: {
        tags: ["Conexão"],
        summary: "Testar token (loja do token)",
        security: SEGURANCA,
        description:
          "🔐 **Requer token** (qualquer permissão).\n\nConfirma que o token é válido e mostra a qual loja ele pertence e quais permissões tem.",
        responses: {
          200: { description: "OK", content: json(ref("Empresa")) },
          401: R401,
          403: R403,
        },
      },
    },
    "/v1/configuracao": {
      get: {
        tags: ["Loja"],
        summary: "Consultar configurações da loja",
        security: SEGURANCA,
        description: descricaoComPermissao("loja:configurar", "Configurações atuais da loja."),
        responses: {
          200: { description: "OK", content: json(ref("ConfiguracaoLoja")) },
          401: R401,
          403: R403,
        },
      },
      patch: {
        tags: ["Loja"],
        summary: "Alterar configurações da loja",
        security: SEGURANCA,
        description: descricaoComPermissao(
          "loja:configurar",
          [
            "Atualização **parcial**: só os campos enviados mudam. Mesmos dados da tela Configurações do painel do lojista — o que for alterado aqui aparece lá, e vice-versa.",
            "",
            "- `horarios` é enviado inteiro (substitui o atual). Dias úteis sempre abertos; sábado e domingo só exigem `de`/`ate` quando `aberto: true`.",
            "- `lojaFechada: true` pausa a loja (para de receber pedidos) independente do horário.",
            "- A loja precisa manter entrega e/ou retirada habilitada.",
            "- `logo` vai em base64 como data URL (`data:image/png;base64,...`) — PNG, JPG, WEBP ou SVG, até 2MB. A miniatura quadrada da vitrine é gerada automaticamente. `logo: null` remove a logo.",
            "",
            "Horários, e-mail e telefone são necessários para a loja ser liberada (onboarding).",
          ].join("\n"),
        ),
        requestBody: {
          required: true,
          content: json(ref("ConfiguracaoLojaEnvio"), {
            nomeLoja: "Lelis Modas",
            horarios: {
              diasUteis: { de: "08:00", ate: "18:00" },
              sabado: { aberto: true, de: "08:00", ate: "12:00" },
              domingo: { aberto: false },
            },
            contatoEmail: "contato@lelis.com.br",
            contatoTelefone: "(11) 3333-4444",
            contatoWhatsapp: "(11) 99999-8888",
            lojaFechada: false,
            pedidoMinimo: "30.00",
            permiteEntrega: true,
            permiteRetirada: true,
            corPrimaria: "#0B3EA8",
          }),
        },
        responses: {
          200: { description: "Configurações atualizadas.", content: json(ref("ConfiguracaoLoja")) },
          400: R400,
          401: R401,
          403: R403,
        },
      },
    },
    "/v1/pedidos": {
      get: {
        tags: ["Pedidos"],
        summary: "Listar pedidos",
        security: SEGURANCA,
        description: descricaoComPermissao(
          "pedidos:ler",
          "Ordenado por `numero` crescente. Para buscar só pedidos novos, guarde o maior `numero` já lido e envie como `cursor`; para capturar também mudanças de status, use `atualizadoDesde`.",
        ),
        parameters: [
          {
            name: "status",
            in: "query",
            description: "Um ou mais status separados por vírgula.",
            schema: { type: "string", example: "ACEITO,SEPARANDO" },
          },
          {
            name: "atualizadoDesde",
            in: "query",
            description: "Só pedidos alterados a partir desta data/hora (ISO 8601).",
            schema: { type: "string", format: "date-time" },
          },
          {
            name: "cursor",
            in: "query",
            description: "Retorna pedidos com `numero` maior que este valor (use `proximoCursor` da página anterior).",
            schema: { type: "integer", minimum: 0 },
          },
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
        ],
        responses: {
          200: {
            description: "OK",
            content: json({
              type: "object",
              properties: {
                itens: { type: "array", items: ref("Pedido") },
                proximoCursor: { type: "integer", nullable: true, description: "Nulo quando não há mais páginas." },
              },
            }),
          },
          400: R400,
          401: R401,
          403: R403,
        },
      },
    },
    "/v1/pedidos/{numero}": {
      get: {
        tags: ["Pedidos"],
        summary: "Consultar pedido",
        security: SEGURANCA,
        description: descricaoComPermissao("pedidos:ler", "Pedido completo pelo número."),
        parameters: [{ $ref: "#/components/parameters/numero" }],
        responses: {
          200: { description: "OK", content: json(ref("Pedido")) },
          401: R401,
          403: R403,
          404: { description: "Pedido não encontrado.", content: json(ref("Erro")) },
        },
      },
    },
    "/v1/pedidos/{numero}/status": {
      patch: {
        tags: ["Pedidos"],
        summary: "Alterar status do pedido",
        security: SEGURANCA,
        description: descricaoComPermissao(
          "pedidos:status",
          [
            "Transições permitidas:",
            "",
            "| Novo status | A partir de |",
            "|---|---|",
            "| `ACEITO` | `EM_PROCESSAMENTO` |",
            "| `SEPARANDO` | `ACEITO` |",
            "| `EM_ROTA` | `ACEITO`, `SEPARANDO` |",
            "| `ENTREGUE` | `ACEITO`, `SEPARANDO`, `EM_ROTA` |",
            "| `CANCELADO` | `EM_PROCESSAMENTO`, `ACEITO`, `SEPARANDO`, `EM_ROTA` |",
            "",
            "`ENTREGUE` e `CANCELADO` são finais. Enviar o status que o pedido já tem é aceito sem erro (idempotente) — seguro pra reenviar após timeout.",
          ].join("\n"),
        ),
        parameters: [{ $ref: "#/components/parameters/numero" }],
        requestBody: {
          required: true,
          content: json(
            {
              type: "object",
              required: ["status"],
              properties: {
                status: { type: "string", enum: ["ACEITO", "SEPARANDO", "EM_ROTA", "ENTREGUE", "CANCELADO"] },
              },
            },
            { status: "ACEITO" },
          ),
        },
        responses: {
          200: { description: "Pedido atualizado.", content: json(ref("Pedido")) },
          400: R400,
          401: R401,
          403: R403,
          404: { description: "Pedido não encontrado.", content: json(ref("Erro")) },
          409: { description: "Transição não permitida a partir do status atual.", content: json(ref("Erro")) },
        },
      },
    },
    "/v1/grupos": rotaEnvioLote({
      tag: "Catálogo",
      resumo: "Enviar grupos de produtos",
      descricao: "Categorias exibidas na vitrine. Renomear um grupo renomeia também o grupo de todos os produtos dele.",
      schemaItem: "GrupoEnvio",
      maxItens: 500,
      escopo: "catalogo:escrever",
      exemplo: {
        itens: [
          { id: 1, nome: "CAMISETAS", ativo: true },
          { id: 2, nome: "CALÇAS", ativo: true },
        ],
      },
    }),
    "/v1/tamanhos": rotaEnvioLote({
      tag: "Catálogo",
      resumo: "Enviar tamanhos (grade)",
      descricao: "Tamanhos usados na grade dos produtos. `ordem` define a ordem de exibição (P, M, G...).",
      schemaItem: "TamanhoEnvio",
      maxItens: 500,
      escopo: "catalogo:escrever",
      exemplo: {
        itens: [
          { id: 1, nome: "P", ordem: 1 },
          { id: 2, nome: "M", ordem: 2 },
          { id: 3, nome: "G", ordem: 3 },
        ],
      },
    }),
    "/v1/cores": rotaEnvioLote({
      tag: "Catálogo",
      resumo: "Enviar cores (grade)",
      descricao: "Cores usadas na grade dos produtos. `hex` (opcional) mostra a amostra da cor na vitrine.",
      schemaItem: "CorEnvio",
      maxItens: 500,
      escopo: "catalogo:escrever",
      exemplo: {
        itens: [
          { id: 1, nome: "AZUL", hex: "#1E40AF" },
          { id: 2, nome: "PRETO", hex: "#000000" },
        ],
      },
    }),
    "/v1/formas-pagamento": rotaEnvioLote({
      tag: "Pagamentos",
      resumo: "Enviar formas de pagamento",
      descricao:
        "Formas de pagamento oferecidas no checkout. `ativo` controla se aparece no checkout. O desconto especial por forma de pagamento é escolhido pelo lojista no painel — não vem do ERP e nunca é alterado por este envio.",
      schemaItem: "FormaPagamentoEnvio",
      maxItens: 100,
      escopo: "pagamentos:escrever",
      exemplo: {
        itens: [
          { id: 1, descricao: "DINHEIRO", maximoParcelas: 1, ativo: true },
          { id: 2, descricao: "CARTÃO DE CRÉDITO", maximoParcelas: 12, ativo: true },
        ],
      },
    }),
    "/v1/produtos": {
      ...rotaEnvioLote({
        tag: "Catálogo",
        resumo: "Enviar produtos (com ou sem grade)",
        descricao:
          "Cadastro completo do produto. Produto com grade (tamanho/cor) envia `grade`: o estoque do produto passa a ser a soma das variações e o cliente escolhe a variação na vitrine. A `grade` enviada **substitui a anterior inteira** — omitir ou enviar `[]` deixa o produto sem grade.",
        schemaItem: "ProdutoEnvio",
        maxItens: 100,
        escopo: "catalogo:escrever",
        exemplo: {
          itens: [
            {
              id: 1,
              nome: "CAMISETA BÁSICA",
              descricao: "Camiseta 100% algodão.",
              grupoId: 1,
              ean: "7894900010015",
              unidade: "UN",
              preco: "59.90",
              precoPromocional: "49.90",
              ativo: true,
              imagens: ["https://exemplo.com/camiseta.jpg"],
              grade: [
                { sku: "CAM-P-AZ", tamanhoId: 1, corId: 1, estoque: "3", imagem: "https://exemplo.com/camiseta-azul.jpg" },
                { sku: "CAM-M-AZ", tamanhoId: 2, corId: 1, estoque: "2" },
                { sku: "CAM-M-PR", tamanhoId: 2, corId: 2, estoque: "0" },
              ],
            },
            {
              id: 2,
              nome: "BONÉ",
              grupoId: 1,
              unidade: "UN",
              preco: "35.00",
              estoque: "10",
            },
          ],
        },
      }),
      patch: {
        tags: ["Catálogo"],
        summary: "Atualizar estoque/preço (parcial)",
        security: SEGURANCA,
        description: descricaoComPermissao(
          "catalogo:escrever",
          "Atualização rápida e parcial — só os campos enviados mudam. Não cria produto: o `id` (e o `sku`, se informado) precisa já existir. Em produto com grade, o estoque é por variação: informe `sku` + `estoque`. Máximo de 1000 itens por envio.",
        ),
        requestBody: {
          required: true,
          content: json(lote("ProdutoAtualizacaoParcial", 1000), {
            itens: [
              { id: 1, sku: "CAM-M-PR", estoque: "5" },
              { id: 2, estoque: "8", preco: "32.00", precoPromocional: null },
            ],
          }),
        },
        responses: {
          200: {
          description: "Ao menos um item foi aceito. Os que não entraram vêm em `rejeitados` com o motivo.",
          content: json(ref("ResultadoLote")),
        },
        422: R422_LOTE,
          400: R400,
          401: R401,
          403: R403,
          409: R409_CATALOGO,
        },
      },
    },
    "/v1/cupons": rotaEnvioLote({
      tag: "Cupons",
      resumo: "Enviar cupons",
      descricao: "Cupons de desconto. A chave é o próprio `codigo` do cupom (mín. 6 caracteres, só letras e números). O contador de usos é mantido pela loja.",
      schemaItem: "CupomEnvio",
      maxItens: 500,
      escopo: "cupons:escrever",
      exemplo: {
        itens: [
          {
            codigo: "BEMVINDO10",
            descricao: "10% na primeira compra",
            tipo: "PERCENTUAL",
            valor: "10.00",
            valorCompraMinima: "50.00",
            dataVencimento: "2026-12-31T23:59:59.000Z",
            limiteUsos: 100,
            ativo: true,
          },
        ],
      },
    }),
  },
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "bjk_...",
        description:
          "Cole aqui **só o token** (ex.: `bjk_a1B2...`), sem a palavra `Bearer` — o Swagger monta o header `Authorization: Bearer <token>` sozinho.",
      },
    },
    parameters: {
      numero: {
        name: "numero",
        in: "path",
        required: true,
        description: "Número do pedido na loja (ex.: 42 para o pedido #42).",
        schema: { type: "integer", minimum: 1 },
      },
    },
    schemas: {
      Erro: {
        type: "object",
        properties: {
          message: { type: "string" },
          issues: {
            type: "array",
            items: { type: "object", properties: { path: { type: "string" }, message: { type: "string" } } },
          },
        },
      },
      Empresa: {
        type: "object",
        properties: {
          id: { type: "string" },
          slug: { type: "string" },
          nome: { type: "string" },
          cpfCnpj: { type: "string", nullable: true },
          origemCatalogo: {
            type: "string",
            enum: ["BEIJAFLOR", "API"],
            description: "`API` = a loja aceita envio de catálogo por esta API.",
          },
          escopos: { type: "array", items: { type: "string" } },
        },
      },
      Horario: {
        type: "object",
        properties: {
          aberto: { type: "boolean", description: "Só em sábado/domingo." },
          de: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$", example: "08:00" },
          ate: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$", example: "18:00" },
        },
      },
      Horarios: {
        type: "object",
        required: ["diasUteis"],
        properties: {
          diasUteis: { allOf: [ref("Horario")], description: "Segunda a sexta — `de` e `ate` obrigatórios." },
          sabado: { allOf: [ref("Horario")], description: "Omitido = fechado." },
          domingo: { allOf: [ref("Horario")], description: "Omitido = fechado." },
        },
      },
      ConfiguracaoLojaEnvio: {
        type: "object",
        description: "Todos os campos são opcionais — envie só o que quer alterar (ao menos um).",
        properties: {
          nomeLoja: { type: "string", maxLength: 120, description: "Nome exibido na vitrine." },
          horarios: ref("Horarios"),
          contatoEmail: { type: "string", format: "email", nullable: true },
          contatoTelefone: { type: "string", nullable: true, description: "Com DDD." },
          contatoWhatsapp: { type: "string", nullable: true, description: "Com DDD." },
          lojaFechada: { type: "boolean", description: "`true` pausa a loja." },
          pedidoMinimo: { ...decimal("30.00"), nullable: true, description: "Nulo = sem pedido mínimo." },
          permiteEntrega: { type: "boolean" },
          permiteRetirada: { type: "boolean" },
          corPrimaria: { type: "string", nullable: true, pattern: "^#[0-9A-Fa-f]{6}$", example: "#0B3EA8" },
          quantidadeMinima: {
            ...decimal("0.100"),
            nullable: true,
            description: "Quantidade mínima (e passo) por item — lojas que vendem por peso/fração. Nulo = 1 unidade.",
          },
          logo: {
            type: "string",
            nullable: true,
            description:
              "Logo em base64 como data URL: `data:image/png;base64,iVBORw0...` (PNG, JPG, WEBP ou SVG, até 2MB). A miniatura da vitrine é gerada automaticamente. `null` remove a logo.",
            example: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
          },
        },
      },
      ConfiguracaoLoja: {
        type: "object",
        properties: {
          nomeLoja: { type: "string" },
          horarios: { allOf: [ref("Horarios")], nullable: true },
          contatoEmail: { type: "string", nullable: true },
          contatoTelefone: { type: "string", nullable: true },
          contatoWhatsapp: { type: "string", nullable: true },
          lojaFechada: { type: "boolean" },
          pedidoMinimo: { type: "string", nullable: true, example: "30.00" },
          permiteEntrega: { type: "boolean" },
          permiteRetirada: { type: "boolean" },
          corPrimaria: { type: "string", nullable: true },
          quantidadeMinima: { type: "string", nullable: true },
          logoUrl: { type: "string", nullable: true, description: "URL pública da logo atual." },
        },
      },
      Pedido: {
        type: "object",
        properties: {
          id: { type: "string" },
          numero: { type: "integer", example: 42 },
          status: { type: "string", enum: STATUS_PEDIDO },
          tipoOperacao: { type: "string", enum: ["ENTREGA", "RETIRADA"] },
          cliente: {
            type: "object",
            properties: {
              nome: { type: "string" },
              cpfCnpj: { type: "string" },
              razaoSocial: { type: "string", nullable: true },
              inscricaoEstadual: { type: "string", nullable: true },
              telefone: { type: "string", nullable: true },
            },
          },
          endereco: {
            type: "object",
            nullable: true,
            description: "Nulo em retirada.",
            properties: {
              cep: { type: "string" },
              rua: { type: "string" },
              numero: { type: "string", nullable: true },
              referencia: { type: "string", nullable: true },
              bairro: { type: "string" },
              cidade: { type: "string" },
              estado: { type: "string" },
            },
          },
          observacao: {
            type: "string",
            nullable: true,
            description: "Observação livre do cliente no checkout (entrega ou retirada).",
          },
          cupomCodigo: { type: "string", nullable: true },
          nota:{ type: "integer", nullable: true, minimum: 1, maximum: 5, description: "Avaliação do cliente." },
          comentario: { type: "string", nullable: true },
          subtotal: dinheiroSaida,
          descontoCupomValor: dinheiroSaida,
          descontoPagamentoValor: dinheiroSaida,
          freteValor: dinheiroSaida,
          total: dinheiroSaida,
          itens: {
            type: "array",
            items: {
              type: "object",
              properties: {
                produtoCodigo: { type: "integer", description: "`id` do produto no seu ERP." },
                descricao: { type: "string" },
                grupoNome: { type: "string", nullable: true },
                precoUnitario: { ...dinheiroSaida, description: "Já inclui os opcionais escolhidos." },
                quantidade: { type: "string", example: "1.000" },
                unidade: { type: "string", nullable: true, example: "UN" },
                precoTotal: dinheiroSaida,
                variacao: {
                  type: "object",
                  nullable: true,
                  description: "Variação da grade escolhida — nulo em produto sem grade.",
                  properties: {
                    sku: { type: "string", example: "CAM-M-AZ" },
                    tamanho: { type: "string", nullable: true, example: "M" },
                    cor: { type: "string", nullable: true, example: "AZUL" },
                  },
                },
                opcionais: {
                  type: "array",
                  items: { type: "object", properties: { descricao: { type: "string" }, valorAdicional: dinheiroSaida } },
                },
                opcionaisGrupo: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      categoria: { type: "string" },
                      descricao: { type: "string" },
                      valorAdicional: dinheiroSaida,
                    },
                  },
                },
              },
            },
          },
          pagamentos: {
            type: "array",
            items: {
              type: "object",
              properties: {
                formaPagamentoCodigo: { type: "string", description: "`id` da forma de pagamento (como texto)." },
                formaPagamentoNome: { type: "string" },
                parcelas: { type: "integer" },
                valor: dinheiroSaida,
              },
            },
          },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      WebhookEvento: {
        type: "object",
        description: "Corpo do POST enviado à URL de webhook (ver seção Webhooks).",
        properties: {
          id: { type: "string", description: "Id único da entrega — use pra descartar duplicatas." },
          evento: { type: "string", enum: ["pedido.criado", "pedido.status_alterado", "teste"] },
          criadoEm: { type: "string", format: "date-time" },
          dados: { allOf: [ref("Pedido")], description: "Pedido completo (no evento `teste`, só uma mensagem)." },
        },
      },
      ResultadoLote: {
        type: "object",
        properties: {
          message: { type: "string", description: "Só na resposta 422 (nenhum item aceito)." },
          recebidos: { type: "integer", example: 2 },
          criados: { type: "integer", example: 1 },
          atualizados: { type: "integer", example: 0 },
          rejeitados: {
            type: "array",
            items: {
              type: "object",
              properties: {
                indice: { type: "integer", description: "Posição do item no array enviado (base 0)." },
                id: { nullable: true, description: "`id` (ou `codigo`) do item, quando informado." },
                erros: { type: "array", items: { type: "string" } },
              },
            },
            example: [{ indice: 1, id: 2, erros: ["grupoId 9 não existe nesta loja — envie o grupo antes (PUT /v1/grupos)."] }],
          },
        },
      },
      GrupoEnvio: {
        type: "object",
        required: ["id", "nome"],
        properties: {
          id: id("Chave do grupo no seu ERP."),
          nome: { type: "string", maxLength: 80 },
          ativo: { type: "boolean", default: true, description: "`false` esconde o grupo (e os produtos dele) da vitrine." },
        },
      },
      TamanhoEnvio: {
        type: "object",
        required: ["id", "nome"],
        properties: {
          id: id("Chave do tamanho no seu ERP."),
          nome: { type: "string", maxLength: 40, example: "GG" },
          ordem: { type: "integer", minimum: 0, description: "Ordem de exibição (P, M, G...). Omitido = mantém a atual." },
        },
      },
      CorEnvio: {
        type: "object",
        required: ["id", "nome"],
        properties: {
          id: id("Chave da cor no seu ERP."),
          nome: { type: "string", maxLength: 40, example: "AZUL" },
          hex: { type: "string", nullable: true, pattern: "^#[0-9A-Fa-f]{6}$", example: "#1E40AF" },
        },
      },
      FormaPagamentoEnvio: {
        type: "object",
        required: ["id", "descricao"],
        properties: {
          id: id("Chave da forma de pagamento no seu ERP."),
          descricao: { type: "string", maxLength: 80 },
          maximoParcelas: { type: "integer", minimum: 1, maximum: 36, default: 1 },
          ativo: { type: "boolean", default: true },
        },
      },
      ProdutoEnvio: {
        type: "object",
        required: ["id", "nome", "grupoId", "unidade", "preco"],
        properties: {
          id: id("Chave do produto no seu ERP."),
          nome: { type: "string", maxLength: 160 },
          descricao: { type: "string", maxLength: 5000, nullable: true, description: "Texto da página do produto (aceita HTML básico)." },
          grupoId: id("`id` de um grupo já enviado."),
          ean: { type: "string", maxLength: 20, nullable: true, example: "7894900010015" },
          unidade: { type: "string", maxLength: 6, example: "UN" },
          preco: decimal("59.90"),
          precoPromocional: { ...decimal("49.90"), nullable: true, description: "Menor que `preco`. Nulo = sem promoção." },
          estoque: {
            ...decimal("10"),
            description: "Ignorado quando há `grade` (o estoque passa a ser a soma das variações). Omitido = mantém o atual.",
          },
          ativo: { type: "boolean", default: true },
          imagens: { type: "array", maxItems: 3, items: { type: "string", format: "uri" } },
          grade: { type: "array", maxItems: 200, items: ref("GradeEnvio") },
        },
      },
      GradeEnvio: {
        type: "object",
        required: ["sku", "estoque"],
        description: "Variação do produto. Informe ao menos um entre `tamanhoId` e `corId`; a combinação não pode se repetir no produto.",
        properties: {
          sku: { type: "string", maxLength: 40, description: "Único na loja." },
          tamanhoId: { ...id("`id` de um tamanho já enviado."), nullable: true },
          corId: { ...id("`id` de uma cor já enviada."), nullable: true },
          estoque: decimal("3"),
          imagem: { type: "string", format: "uri", nullable: true, description: "Foto da variação (ex.: da cor)." },
        },
      },
      ProdutoAtualizacaoParcial: {
        type: "object",
        required: ["id"],
        properties: {
          id: id("`id` de um produto já enviado."),
          sku: { type: "string", description: "Informe junto com `estoque` pra atualizar uma variação da grade." },
          estoque: decimal("5"),
          preco: decimal("32.00"),
          precoPromocional: { ...decimal("29.90"), nullable: true },
          ativo: { type: "boolean" },
        },
      },
      CupomEnvio: {
        type: "object",
        required: ["codigo", "tipo"],
        properties: {
          codigo: { type: "string", minLength: 6, maxLength: 40, pattern: "^[A-Za-z0-9]+$", description: "Chave do cupom na loja (gravado em maiúsculas)." },
          descricao: { type: "string", nullable: true },
          tipo: { type: "string", enum: ["VALOR", "PERCENTUAL", "FRETE_GRATIS"] },
          valor: { ...decimal("10.00"), nullable: true, description: "Obrigatório exceto em FRETE_GRATIS. PERCENTUAL: até 100." },
          valorCompraMinima: { ...decimal("50.00"), nullable: true },
          dataVencimento: { type: "string", format: "date-time", nullable: true },
          limiteUsos: { type: "integer", nullable: true, description: "Nulo = sem limite." },
          ativo: { type: "boolean", default: true },
        },
      },
    },
  },
};

module.exports = { spec };
