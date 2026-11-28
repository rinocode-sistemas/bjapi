// Collection do Postman (formato v2.1) gerada a partir da especificação
// OpenAPI (docs/openapi.js) — servida em /api/v1/postman.json. Gerada na
// hora, a partir da mesma fonte do Swagger, então nunca fica desatualizada.
//
// Uma pasta por tag, um request por endpoint, com o exemplo de corpo do
// Swagger já preenchido. Autenticação Bearer configurada na collection
// inteira, lendo a variável {{token}}; a URL base vem de {{baseUrl}}.
const { spec } = require("./openapi");

const METODOS = ["get", "post", "put", "patch", "delete"];

function resolverRef(obj) {
  if (!obj || !obj.$ref) return obj;
  return obj.$ref
    .replace(/^#\//, "")
    .split("/")
    .reduce((o, k) => o?.[k], spec);
}

// "/v1/pedidos/{numero}/status" -> segmentos com variável ":numero".
function montarUrl(caminho, parametros) {
  const caminhoPostman = caminho.replace(/\{(\w+)\}/g, ":$1");
  const segmentos = caminhoPostman.split("/").filter(Boolean);

  const variaveisDeCaminho = parametros
    .filter((p) => p.in === "path")
    .map((p) => ({
      key: p.name,
      value: String(p.example ?? p.schema?.example ?? (p.schema?.type === "integer" ? 1 : "")),
      description: p.description ?? "",
    }));

  // Filtros opcionais entram desligados — o usuário liga o que quiser testar.
  const query = parametros
    .filter((p) => p.in === "query")
    .map((p) => ({
      key: p.name,
      value: String(p.schema?.example ?? p.schema?.default ?? ""),
      description: p.description ?? "",
      disabled: true,
    }));

  return {
    raw: `{{baseUrl}}${caminhoPostman}`,
    host: ["{{baseUrl}}"],
    path: segmentos,
    ...(query.length ? { query } : {}),
    ...(variaveisDeCaminho.length ? { variable: variaveisDeCaminho } : {}),
  };
}

function corpoDeExemplo(operacao) {
  const conteudo = operacao.requestBody?.content?.["application/json"];
  if (!conteudo) return null;
  const exemplo = conteudo.example ?? conteudo.schema?.example;
  if (exemplo === undefined) return null;
  return {
    mode: "raw",
    raw: JSON.stringify(exemplo, null, 2),
    options: { raw: { language: "json" } },
  };
}

// Descrição do Swagger vem com markdown/emoji pensado pra página — no
// Postman fica só o texto, que ele também renderiza como markdown.
function descricao(operacao) {
  return [operacao.description, operacao.summary].find(Boolean) ?? "";
}

function gerarCollectionPostman({ baseUrl }) {
  const pastas = new Map(spec.tags.map((t) => [t.name, { name: t.name, description: t.description, item: [] }]));

  for (const [caminho, operacoes] of Object.entries(spec.paths)) {
    for (const metodo of METODOS) {
      const operacao = operacoes[metodo];
      if (!operacao) continue;

      const parametros = (operacao.parameters ?? []).map(resolverRef);
      const corpo = corpoDeExemplo(operacao);
      const tag = operacao.tags?.[0] ?? "Outros";
      if (!pastas.has(tag)) pastas.set(tag, { name: tag, item: [] });

      pastas.get(tag).item.push({
        name: operacao.summary ?? `${metodo.toUpperCase()} ${caminho}`,
        request: {
          method: metodo.toUpperCase(),
          header: corpo ? [{ key: "Content-Type", value: "application/json" }] : [],
          url: montarUrl(caminho, parametros),
          ...(corpo ? { body: corpo } : {}),
          description: descricao(operacao),
        },
        response: [],
      });
    }
  }

  return {
    info: {
      name: spec.info.title,
      description:
        "Gerada a partir da documentação (Swagger) da API.\n\n" +
        "**Antes de usar:** na aba *Variables* da collection, preencha `token` com o token de API da loja (bjk_...). " +
        "`baseUrl` já vem com o endereço do servidor de onde a collection foi baixada.\n\n" +
        "Ordem de envio do catálogo: grupos, tamanhos, cores e formas de pagamento → produtos.",
      version: spec.info.version,
      schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
    },
    auth: {
      type: "bearer",
      bearer: [{ key: "token", value: "{{token}}", type: "string" }],
    },
    variable: [
      { key: "baseUrl", value: baseUrl, type: "string" },
      { key: "token", value: "", type: "string" },
    ],
    item: [...pastas.values()].filter((p) => p.item.length > 0),
  };
}

module.exports = { gerarCollectionPostman };
