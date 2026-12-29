const { HttpError } = require("./httpError");
const { apenasDigitos, cpfCnpjValido } = require("./documento");
const { enviarPedidoParaErp } = require("./enviarPedidoErp");
const { podeTerChegado } = require("./explicarErroErp");

// Depois de um envio sem resposta, o ERP ainda pode estar gravando o pedido:
// antes disto, nem a loja o acharia lá, nem o ERP o reconheceria como repetido.
const ESPERA_SEM_RESPOSTA_MS = 2 * 60 * 1000;

// Vale como erro do pedido enquanto o reenvio está no ar; se a API cair no
// meio, é o que fica (podeTerChegado reconhece a frase).
const ENVIO_SEM_RESPOSTA = "O reenvio foi interrompido: o beijaflor ERP ainda não confirmou o pedido.";

// Aceito aqui, mas fora do ERP: a loja ainda precisa resolver. O status continua
// ACEITO — o cliente já foi avisado, e aceitar de novo enviaria outra vez.
const PENDENTE_NO_ERP = {
  statusEnvioErp: "ERRO",
  status: { notIn: ["EM_PROCESSAMENTO", "CANCELADO"] },
  empresa: { origemCatalogo: "BEIJAFLOR" },
};

// Dados do cliente corrigidos pela loja, prontos pra gravar no pedido.
function corrigirCliente(pedido, cliente) {
  if (!cpfCnpjValido(cliente.cpfCnpj)) {
    throw new HttpError(400, "CPF/CNPJ inválido. Confira o número.");
  }
  const documento = apenasDigitos(cliente.cpfCnpj);
  const cnpj = documento.length === 14;
  // Mesma regra do checkout: CNPJ exige endereço, mesmo na retirada.
  if (cnpj && !pedido.enderecoRua) {
    throw new HttpError(
      400,
      "Para CNPJ o ERP precisa do endereço, e este pedido não tem: lance-o direto no ERP.",
    );
  }
  const telefone = apenasDigitos(cliente.telefone);
  if (telefone.length < 10) throw new HttpError(400, "Informe um telefone válido, com DDD.");
  return {
    clienteCpfCnpj: documento,
    clienteNome: cliente.nome,
    clienteTelefone: telefone,
    clienteInscricaoEstadual: cnpj ? cliente.inscricaoEstadual || null : null,
  };
}

// Manda de novo ao ERP um pedido aceito cujo envio deu erro, com os dados do
// cliente corrigidos. Só lança pelo que impede de tentar: a recusa do ERP fica
// gravada no pedido, como no aceite.
//
// Contra venda duplicada no ERP:
// - o PedidoExterno é fixo por pedido, e o ERP não grava o mesmo duas vezes
//   (enviarPedidoErp.js). Só não protege os pedidos de antes de ele ser fixo,
//   nem o que a loja lançou à mão — daí a confirmação (`conferidoNoErp`);
// - o pedido é reservado no banco antes do envio: duas abas ou duas instâncias
//   da API não passam juntas;
// - depois de um envio sem resposta, espera antes de deixar tentar de novo.
async function reenviarPedidoParaErp(prisma, empresaId, pedidoId, { cliente, conferidoNoErp }) {
  const pedido = await prisma.pedido.findFirst({
    where: { id: pedidoId, empresaId },
    include: { empresa: { select: { origemCatalogo: true } } },
  });
  if (!pedido) throw new HttpError(404, "Pedido não encontrado.");
  if (pedido.empresa.origemCatalogo !== "BEIJAFLOR") {
    throw new HttpError(409, "O envio ao ERP só existe para lojas integradas ao beijaflor.");
  }
  if (pedido.status === "EM_PROCESSAMENTO" || pedido.status === "CANCELADO") {
    throw new HttpError(409, "Só pedidos aceitos vão para o ERP.");
  }
  if (pedido.statusEnvioErp === "ENVIADO") {
    const numero = pedido.erpPedidoId ? `, com o nº ${pedido.erpPedidoId}` : "";
    throw new HttpError(409, `Este pedido já está no ERP${numero}.`);
  }
  if (pedido.statusEnvioErp !== "ERRO") {
    throw new HttpError(409, "O envio deste pedido ao ERP ainda não terminou.");
  }
  if (!conferidoNoErp) {
    throw new HttpError(409, "Confirme que o pedido não está no ERP: reenviar poderia duplicá-lo.");
  }
  const espera = pedido.updatedAt.getTime() + ESPERA_SEM_RESPOSTA_MS - Date.now();
  if (podeTerChegado(pedido.erpErro) && espera > 0) {
    throw new HttpError(
      409,
      `O último envio ficou sem resposta e o ERP ainda pode estar gravando o pedido. Espere ${Math.ceil(espera / 1000)} segundos e confira lá antes de reenviar.`,
    );
  }

  // Reserva: só passa quem ainda vê o pedido como estava na leitura acima.
  const { count } = await prisma.pedido.updateMany({
    where: { id: pedido.id, statusEnvioErp: "ERRO", updatedAt: pedido.updatedAt },
    data: { ...corrigirCliente(pedido, cliente), erpErro: ENVIO_SEM_RESPOSTA },
  });
  if (count === 0) {
    throw new HttpError(409, "Este pedido acabou de mudar ou já está sendo reenviado. Atualize a página.");
  }
  await enviarPedidoParaErp(prisma, empresaId, pedido.id);
}

// A loja diz que o pedido já está no ERP (lançou à mão, ou o envio chegou e só a
// resposta se perdeu). Sai da pendência e não vai mais ser enviado. Fica sem o
// número do ERP de propósito: digitado errado, o painel faturaria outra venda.
async function marcarPedidoNoErp(prisma, empresaId, pedidoId) {
  const { count } = await prisma.pedido.updateMany({
    where: { id: pedidoId, empresaId, ...PENDENTE_NO_ERP },
    data: { statusEnvioErp: "ENVIADO", erpPedidoId: null, erpErro: null },
  });
  if (count === 0) {
    throw new HttpError(409, "Este pedido não está mais pendente no ERP. Atualize a página.");
  }
}

module.exports = { PENDENTE_NO_ERP, reenviarPedidoParaErp, marcarPedidoNoErp };
