const prisma = require("./prisma");
const { LIMITE_TENTATIVAS } = require("./faturarPedidoErp");

// Serialização de pedido compartilhada entre o painel admin
// (routes/pedidos.routes.js) e a API externa (routes/apiExterna.routes.js).

// Unidade (KG, UN, ...) dos produtos dos pedidos — PedidoItem não guarda a
// unidade, então busca no cadastro atual numa única consulta por lista.
async function unidadesDosPedidos(empresaId, pedidos) {
  const codigos = [...new Set(pedidos.flatMap((p) => p.itens.map((i) => i.produtoCodigo)))];
  if (codigos.length === 0) return new Map();
  const produtos = await prisma.produto.findMany({
    where: { empresaId, codigo: { in: codigos } },
    select: { codigo: true, unidade: true },
  });
  return new Map(produtos.map((p) => [p.codigo, p.unidade?.trim() || null]));
}

function toAdminPedido(pedido, unidades = new Map()) {
  return {
    id: pedido.id,
    numero: pedido.numero,
    status: pedido.status,
    statusEnvioErp: pedido.statusEnvioErp,
    erpPedidoId: pedido.erpPedidoId,
    erpErro: pedido.erpErro,
    erpFaturadoEm: pedido.erpFaturadoEm ? pedido.erpFaturadoEm.toISOString() : null,
    erpFaturamentoTentativas: pedido.erpFaturamentoTentativas,
    // Tentativas de faturar pelo painel esgotadas — só dá pelo ERP.
    erpFaturarSomenteNoErp:
      !pedido.erpFaturadoEm && pedido.erpFaturamentoTentativas >= LIMITE_TENTATIVAS,
    tipoOperacao: pedido.tipoOperacao,
    cliente: {
      nome: pedido.clienteNome,
      cpfCnpj: pedido.clienteCpfCnpj,
      razaoSocial: pedido.clienteRazaoSocial,
      inscricaoEstadual: pedido.clienteInscricaoEstadual,
      telefone: pedido.clienteTelefone,
    },
    endereco:
      pedido.tipoOperacao === "ENTREGA"
        ? {
            cep: pedido.enderecoCep,
            rua: pedido.enderecoRua,
            numero: pedido.enderecoNumero,
            referencia: pedido.enderecoReferencia,
            bairro: pedido.enderecoBairro,
            cidade: pedido.enderecoCidade,
            estado: pedido.enderecoEstado,
          }
        : null,
    observacao: pedido.observacao ?? null,
    cupomCodigo: pedido.cupomCodigo,
    nota: pedido.nota,
    comentario: pedido.comentario,
    subtotal: pedido.subtotal.toString(),
    descontoCupomValor: pedido.descontoCupomValor.toString(),
    descontoPagamentoValor: pedido.descontoPagamentoValor.toString(),
    freteValor: pedido.freteValor.toString(),
    total: pedido.total.toString(),
    itens: pedido.itens.map((i) => ({
      produtoCodigo: i.produtoCodigo,
      descricao: i.descricao,
      grupoNome: i.grupoNome,
      precoUnitario: i.precoUnitario.toString(),
      quantidade: i.quantidade.toString(),
      unidade: unidades.get(i.produtoCodigo) ?? null,
      precoTotal: i.precoTotal.toString(),
      opcionais: i.opcionais ?? [],
      opcionaisGrupo: i.opcionaisGrupo ?? [],
      // Variação da grade (só em loja com catálogo via API) — null sem grade.
      variacao: i.sku ? { sku: i.sku, tamanho: i.gradeTamanho, cor: i.gradeCor } : null,
    })),
    pagamentos: pedido.pagamentos.map((p) => ({
      formaPagamentoCodigo: p.formaPagamentoCodigo,
      formaPagamentoNome: p.formaPagamentoNome,
      parcelas: p.parcelas,
      valor: p.valor.toString(),
    })),
    createdAt: pedido.createdAt.toISOString(),
  };
}

// Contrato da API externa e dos webhooks — sem os campos do envio pro
// beijaflor (canal paralelo, não interessa ao ERP de terceiro).
function toPedidoExterno(pedido, unidades) {
  /* eslint-disable no-unused-vars */
  const {
    statusEnvioErp,
    erpPedidoId,
    erpErro,
    erpFaturadoEm,
    erpFaturamentoTentativas,
    erpFaturarSomenteNoErp,
    ...resto
  } = toAdminPedido(pedido, unidades);
  /* eslint-enable no-unused-vars */
  return { ...resto, updatedAt: pedido.updatedAt.toISOString() };
}

module.exports = { unidadesDosPedidos, toAdminPedido, toPedidoExterno };
