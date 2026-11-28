// Regra de conclusão do onboarding — compartilhada entre a checagem
// autenticada (painel admin) e o filtro do diretório público de lojas
// (só lojas com onboarding completo aparecem lá).
//
// Cliente integração (catálogo via API, ver Empresa.origemCatalogo) não
// passa pelo beijaflor: o passo 1 é o ERP dele ter enviado produtos E ao
// menos uma forma de pagamento ativa no site (sem isso o cliente não
// consegue finalizar a compra — no beijaflor a sincronização sempre traz as
// formas, aqui depende do PUT /v1/formas-pagamento). O vendedor padrão (que
// só existe pro envio de pedido ao beijaflor) não é exigido no passo 2.
function calcularOnboarding(
  empresa,
  { totalVendedores, totalBairros, totalProdutos = 0, totalFormasAtivas = 0 },
) {
  const viaApi = empresa.origemCatalogo === "API";
  const passo1 = viaApi
    ? totalProdutos > 0 && totalFormasAtivas > 0
    : Boolean(empresa.ultimaSincronizacao) && totalVendedores > 0;
  const diasUteis = empresa.horarios?.diasUteis;
  const passo2 = Boolean(
    (viaApi || empresa.vendedorPadraoCodigo != null) &&
      diasUteis?.de &&
      diasUteis?.ate &&
      empresa.contatoEmail &&
      empresa.contatoTelefone,
  );
  const passo3 = empresa.bairrosFreteGratis || totalBairros > 0;

  return { passo1, passo2, passo3, completo: passo1 && passo2 && passo3 };
}

module.exports = { calcularOnboarding };
