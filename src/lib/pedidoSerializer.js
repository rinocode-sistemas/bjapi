const prisma = require("./prisma");
const { LIMITE_TENTATIVAS } = require("./faturarPedidoErp");
const { explicarErroErp } = require("./explicarErroErp");

// Serialização de pedido compartilhada entre o painel admin
// (routes/pedidos.routes.js) e a API externa (routes/apiExterna.routes.js).

// Cadastro atual dos produtos dos pedidos, por código, numa única consulta por
// lista: a unidade (KG, UN, ...), que PedidoItem não guarda, e se o produto
// continua ativo (explica a recusa do ERP).
async function produtosDosPedidos(empresaId, pedidos) {
  const codigos = [...new Set(pedidos.flatMap((p) => p.itens.map((i) => i.produtoCodigo)))];
  if (codigos.length === 0) return new Map();
  const produtos = await prisma.produto.findMany({
    where: { empresaId, codigo: { in: codigos } },
    select: { codigo: true, unidade: true, ativo: true },
  });
  return new Map(
    produtos.map((p) => [p.codigo, { unidade: p.unidade?.trim() || null, ativo: p.ativo }]),
  );
}

function toAdminPedido(pedido, produtos) {
  return {
    id: pedido.id,
    numero: pedido.numero,
    status: pedido.status,
    statusEnvioErp: pedido.statusEnvioErp,
    erpPedidoId: pedido.erpPedidoId,
    erpErro: pedido.erpErro,
    // O erro acima explicado pra loja: { titulo, motivo, orientacao }.
    erpErroDetalhe:
      pedido.statusEnvioErp === "ERRO"
        ? explicarErroErp(pedido.erpErro, pedido.itens, produtos)
        : null,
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
      unidade: produtos.get(i.produtoCodigo)?.unidade ?? null,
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
function toPedidoExterno(pedido, produtos) {
  /* eslint-disable no-unused-vars */
  const {
    statusEnvioErp,
    erpPedidoId,
    erpErro,
    erpErroDetalhe,
    erpFaturadoEm,
    erpFaturamentoTentativas,
    erpFaturarSomenteNoErp,
    ...resto
  } = toAdminPedido(pedido, produtos);
  /* eslint-enable no-unused-vars */
  return { ...resto, updatedAt: pedido.updatedAt.toISOString() };
}

module.exports = { produtosDosPedidos, toAdminPedido, toPedidoExterno };
