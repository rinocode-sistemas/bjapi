const { HttpError } = require("./httpError");
const {
  ajax,
  comSessaoDaEmpresa,
  decodeHtml,
  BeijaflorWebError,
  SessaoExpirada,
} = require("./beijaflorWeb");

// Faturamento do pedido no beijaflor ERP pelo mesmo caminho da tela
// /Movimentos/PedidoDeVenda do site: o Faturar abre a tela de pagamento
// (/FormaDePagamento), a grade traz os pagamentos lançados no pedido e o
// Confirmar fatura. Portado do protótipo validado no alterfiscal
// (pedido.server.ts); endpoints tirados de uma captura do navegador.
//
// Sem o Gravar do pedido: a tela grava antes de faturar porque o usuário pode
// ter editado o pedido; aqui nada é editado, e remontar o formulário só
// arriscaria sobrescrever dados.
//
// O pedido chega no ERP no aceite (enviarPedidoErp.js), que guarda o número
// dele em Pedido.erpPedidoId — é esse número que a tela busca.

const ARQUIVO = "PEDIDODEVENDA";
// O Confirmar gera o financeiro do pedido no ERP: mais lento que o resto.
const TIMEOUT_CONFIRMAR_MS = 60000;

// Tentativas de faturamento pelo painel, por pedido (Pedido.erpFaturamentoTentativas).
// Só conta a que chega a enviar o Confirmar: bloqueio da grade, login
// recusado ou ERP fora do ar não fazem nada no ERP, então não gastam
// tentativa. Esgotadas, o pedido só pode ser faturado direto no ERP — não
// insistir numa operação que já falhou lá dentro.
const LIMITE_TENTATIVAS = 2;
const MENSAGEM_LIMITE = `Não é mais possível faturar este pedido pelo painel (${LIMITE_TENTATIVAS} tentativas sem sucesso). Fature direto no beijaflor ERP.`;

class LimiteDeTentativas extends Error {}

const resumo = (txt) => String(txt).replace(/\s+/g, " ").trim().slice(0, 300) || "(vazia)";

// O Confirmar responde a mensagem como texto JSON: "\"Pedido faturado com sucesso.\"".
function mensagem(txt) {
  try {
    const j = JSON.parse(txt);
    if (typeof j === "string") return resumo(j);
  } catch {
    /* não era JSON */
  }
  return resumo(txt);
}

const reais = (v) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

function numero(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.includes(",") ? v.replace(/\./g, "").replace(",", ".") : v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

const texto = (v) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");

const MOTIVOS_GENERICOS = /^(bad request|internal server error|ok|)$/i;

// Texto legível de uma resposta de erro do ERP — "" quando não há nada útil.
// Aceita texto JSON ("\"Caixa fechado\""), objeto ({ Message | msg | ... }),
// lista de validação ([{ ErrorMessage }]), HTML (título ou texto sem as tags)
// e, por último, o motivo do status HTTP (HttpStatusCodeResult(400, "...")).
function mensagemDeErro(txt, statusText) {
  const limpo = (s) => decodeHtml(String(s)).replace(/\s+/g, " ").trim().slice(0, 300);
  let j;
  let ehJson = false;
  try {
    j = JSON.parse(txt);
    ehJson = true;
  } catch {
    /* texto ou HTML */
  }
  if (ehJson) {
    if (typeof j === "string" && limpo(j)) return limpo(j);
    if (Array.isArray(j)) {
      const msgs = j.map((e) => e?.ErrorMessage).filter((m) => typeof m === "string" && m.trim());
      if (msgs.length) return limpo(msgs.join(" · "));
    } else if (j && typeof j === "object") {
      for (const k of ["Message", "message", "msg", "Msg", "mensagem", "Mensagem", "erro", "Erro"]) {
        if (typeof j[k] === "string" && limpo(j[k])) return limpo(j[k]);
      }
    }
  } else if (typeof txt === "string" && txt.trim()) {
    const titulo = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(txt);
    const texto = titulo
      ? titulo[1]
      : txt.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ");
    if (limpo(texto)) return limpo(texto);
  }
  const motivo = limpo(statusText ?? "");
  return MOTIVOS_GENERICOS.test(motivo) ? "" : motivo;
}

const comPonto = (s) => (/[.!?]$/.test(s) ? s : `${s}.`);

// O ERP respondeu 400 ao abrir o pagamento do pedido: regra de negócio de lá
// (o caso visto foi o caixa fechado). Não é falha nossa nem do ERP — vira
// bloqueio, com a mensagem do ERP e o que fazer.
function motivoRecusa(status, msg) {
  if (msg && /caixa/i.test(msg)) {
    return `O beijaflor ERP recusou abrir o pagamento do pedido: ${comPonto(msg)} Abra o caixa no ERP e consulte de novo.`;
  }
  if (msg) {
    return `O beijaflor ERP recusou abrir o pagamento do pedido: ${comPonto(msg)} Resolva no ERP e consulte de novo.`;
  }
  return `O beijaflor ERP recusou abrir o pagamento do pedido (HTTP ${status}). Confira se o caixa está aberto no ERP e consulte de novo.`;
}

async function lerJson(res, oque) {
  const txt = await res.text();
  if (!res.ok) {
    const msg = mensagemDeErro(txt, res.statusText);
    throw new BeijaflorWebError(`${oque} retornou HTTP ${res.status}${msg ? `: ${msg}` : "."}`);
  }
  if (!txt.trim()) return null;
  try {
    return JSON.parse(txt);
  } catch {
    throw new BeijaflorWebError(`Resposta inesperada do beijaflor ERP em ${oque}: ${resumo(txt)}`);
  }
}

// ── Leitura no ERP ───────────────────────────────────────────────────

// O pedido como o site devolve; null quando não existe.
async function buscarPedido(sessao, codigo) {
  const res = await ajax(
    sessao,
    "/Movimentos/PedidoDeVenda/Buscar",
    new URLSearchParams({ id: String(codigo) }),
  );
  if (res.status === 400) {
    await res.arrayBuffer().catch(() => {});
    return null; // "Registro não encontrado"
  }
  const p = await lerJson(res, "Buscar pedido");
  if (p === null) return null;
  // Nunca seguir com um pedido que não seja exatamente o pedido pedido.
  if (typeof p !== "object" || !(Number(p.Id) > 0)) {
    throw new BeijaflorWebError(`Resposta inesperada ao buscar o pedido: ${resumo(JSON.stringify(p))}`);
  }
  if (Number(p.Codigo) !== codigo) {
    throw new BeijaflorWebError(
      `O beijaflor ERP devolveu o pedido ${texto(p.Codigo)} em vez do ${codigo}.`,
    );
  }
  return p;
}

const estaFaturado = (p) => p.Faturado === true || p.EstaFaturado === true;

// Linha da grade como o site devolve:
// {"id":10266071,"descricao":"Cheque","valor":"45,00","juros":"0,00","total":"45,00",
//  "vencimento":"08/12/2026","observacao":"À Vista"}
function pagamento(o) {
  return {
    forma: texto(o.descricao) || resumo(JSON.stringify(o)).slice(0, 80),
    vencimento: texto(o.vencimento),
    observacao: texto(o.observacao),
    valor: numero(o.total ?? o.valor),
  };
}

const gradeRecusada = (status, msg) => ({
  pagamentos: [],
  totalPago: null,
  restante: null,
  gradeLida: false,
  recusa: motivoRecusa(status, msg),
});

// Abre a tela de pagamento como o botão Faturar faz e lê a grade:
// {"data":[…linhas…],"totais":{"valorTotal":"45,00","valorParcial":"45,00","valorRestante":"0,00",…}}
// Só aceita esse formato: na dúvida, falha, em vez de tomar a grade por preenchida.
// 400 ao abrir (ex.: caixa fechado no ERP) volta como `recusa`, não como erro.
async function gradeDePagamentos(sessao, id) {
  const tela = await ajax(
    sessao,
    "/FormaDePagamento",
    new URLSearchParams({ arquivo: ARQUIVO, ArquivoId: String(id) }),
  );
  const corpoTela = await tela.text();
  if (tela.status === 400) {
    return gradeRecusada(400, mensagemDeErro(corpoTela, tela.statusText));
  }
  if (!tela.ok) {
    const msg = mensagemDeErro(corpoTela, tela.statusText);
    throw new BeijaflorWebError(
      `Tela de pagamento retornou HTTP ${tela.status}${msg ? `: ${msg}` : "."}`,
    );
  }

  const res = await ajax(
    sessao,
    "/FormaDePagamento/TrazFormaDePagamento",
    new URLSearchParams({ arquivo: ARQUIVO, arquivoId: String(id) }),
  );
  if (res.status === 400) {
    return gradeRecusada(400, mensagemDeErro(await res.text(), res.statusText));
  }
  const j = await lerJson(res, "Grade de pagamentos");
  if (j === null) {
    return { pagamentos: [], totalPago: null, restante: null, gradeLida: true, recusa: null };
  }
  const data = typeof j === "object" ? j.data : undefined;
  if (!Array.isArray(data)) {
    throw new BeijaflorWebError(
      `Formato da grade de pagamentos desconhecido: ${resumo(JSON.stringify(j))}`,
    );
  }
  const pagamentos = data.map((o) => pagamento(o ?? {}));
  const totais = j.totais && typeof j.totais === "object" ? j.totais : {};
  const valores = pagamentos.map((x) => x.valor);
  const soma =
    pagamentos.length && valores.every((v) => v !== null)
      ? valores.reduce((a, v) => a + v, 0)
      : null;
  return {
    pagamentos,
    totalPago: numero(totais.valorParcial) ?? soma,
    restante: numero(totais.valorRestante),
    gradeLida: true,
    recusa: null,
  };
}

// Motivo pra não faturar; null quando pode.
function bloqueio(p) {
  if (p.faturado) return "Pedido já faturado no ERP.";
  if (p.recusa) return p.recusa;
  if (!p.pagamentos.length) {
    return "Sem pagamento na grade do pedido no ERP: lance o pagamento no beijaflor antes de faturar.";
  }
  const falta =
    p.restante ??
    (p.valorTotal !== null && p.totalPago !== null ? p.valorTotal - p.totalPago : null);
  if (falta !== null && falta > 0.005) {
    return `Falta lançar ${reais(falta)} na grade de pagamentos do pedido no ERP.`;
  }
  return null;
}

async function consultarNoErp(sessao, codigo) {
  const p = await buscarPedido(sessao, codigo);
  if (!p) return null;
  const faturado = estaFaturado(p);
  // Pedido faturado não tem por que abrir a tela de pagamento.
  const grade = faturado
    ? { pagamentos: [], totalPago: null, restante: null, gradeLida: false, recusa: null }
    : await gradeDePagamentos(sessao, Number(p.Id));
  const pedido = { id: Number(p.Id), codigo, valorTotal: numero(p.ValorTotal), faturado, ...grade };
  return { ...pedido, bloqueio: bloqueio(pedido) };
}

// Depois do Confirmar enviado, a única fonte confiável é o próprio pedido no
// ERP. Nada daqui pode lançar SessaoExpirada: o chamador repetiria o
// faturamento sem saber se o primeiro passou.
async function conferirFaturado(sessao, codigo) {
  try {
    const p = await buscarPedido(sessao, codigo);
    return p ? estaFaturado(p) : null;
  } catch {
    return null; // não deu pra conferir
  }
}

// Confere tudo de novo no momento de faturar (o pedido pode ter mudado desde
// a consulta), confirma e só dá como faturado se o ERP passar a marcar o
// pedido assim. Resultado:
//   faturado       — o ERP marcou o pedido como faturado
//   bloqueado      — nem tentou: falta pagamento na grade, já faturado etc.
//   nao_encontrado — o número não existe no ERP
//   recusado       — o ERP respondeu e o pedido segue sem faturar
//   incerto        — enviado, mas não deu pra saber se faturou (conferir no ERP)
// `antesDeConfirmar` roda logo antes do Confirmar (conta a tentativa) e pode
// lançar pra impedir o envio.
async function faturarNoErp(sessao, codigo, antesDeConfirmar) {
  const pedido = await consultarNoErp(sessao, codigo);
  if (!pedido) return { status: "nao_encontrado" };
  if (pedido.bloqueio) return { status: "bloqueado", pedido };
  await antesDeConfirmar();

  const body = new URLSearchParams({
    arquivo: ARQUIVO,
    ArquivoId: String(pedido.id),
    ajax: "true",
  });
  let res;
  try {
    res = await ajax(sessao, "/FormaDePagamento/Confirmar", body, {
      timeoutMs: TIMEOUT_CONFIRMAR_MS,
    });
  } catch (err) {
    // Redirecionou pro login: o Confirmar não foi processado, pode repetir.
    if (err instanceof SessaoExpirada) throw err;
    // Caiu no meio (timeout/rede): o ERP pode ter faturado mesmo assim.
    const faturado = await conferirFaturado(sessao, codigo);
    if (faturado) return { status: "faturado", pedido: comoFaturado(pedido), mensagemErp: "" };
    return {
      status: "incerto",
      erro: `O faturamento foi enviado, mas o beijaflor ERP não respondeu (${err.message}). Confira o pedido no ERP antes de tentar de novo.`,
    };
  }

  // Daqui em diante o Confirmar já foi processado: nenhum erro pode subir
  // como SessaoExpirada, senão o chamador repetiria o faturamento.
  let mensagemErp = "";
  try {
    mensagemErp = mensagem(await res.text());
  } catch {
    /* corpo perdido; a conferência abaixo decide */
  }
  if (res.ok) {
    // A tela consulta o TEF do pedido logo depois de confirmar; segue o mesmo caminho.
    await ajax(
      sessao,
      "/Movimentos/PedidoDeVenda/ValidaTEF",
      new URLSearchParams({ pedidoCodigo: String(pedido.id) }),
    )
      .then((r) => r.arrayBuffer())
      .catch(() => {});
  }

  const faturado = await conferirFaturado(sessao, codigo);
  if (faturado) return { status: "faturado", pedido: comoFaturado(pedido), mensagemErp };
  if (faturado === null) {
    return {
      status: "incerto",
      erro: "O faturamento foi enviado, mas não deu para conferir o pedido no beijaflor ERP. Confira no ERP antes de tentar de novo.",
      mensagemErp,
    };
  }
  return {
    status: "recusado",
    erro: res.ok
      ? "O beijaflor ERP respondeu, mas o pedido não ficou marcado como faturado."
      : `O beijaflor ERP recusou o faturamento (HTTP ${res.status}).`,
    mensagemErp,
  };
}

function comoFaturado(pedido) {
  const p = { ...pedido, faturado: true };
  return { ...p, bloqueio: bloqueio(p) };
}

// ── Pedido da loja ───────────────────────────────────────────────────

// Erros de comunicação com o ERP viram 502 com a mensagem — o admin precisa
// ver o motivo, não um "erro interno".
function erroDoErp(err) {
  if (err instanceof HttpError) return err;
  if (err?.name === "TimeoutError") {
    return new HttpError(502, "O beijaflor ERP demorou demais para responder.");
  }
  if (err instanceof BeijaflorWebError) return new HttpError(502, err.message);
  // fetch sem resposta (DNS, conexão recusada...).
  if (err instanceof TypeError && /fetch failed/i.test(err.message)) {
    return new HttpError(502, "Não foi possível conectar ao beijaflor ERP.");
  }
  return err; // erro nosso (banco etc.): segue pro errorHandler
}

// Valida o pedido da loja e devolve o número dele no ERP.
async function carregarPedido(prisma, empresaId, pedidoId) {
  const pedido = await prisma.pedido.findFirst({ where: { id: pedidoId, empresaId } });
  if (!pedido) throw new HttpError(404, "Pedido não encontrado.");

  const empresa = await prisma.empresa.findUnique({ where: { id: empresaId } });
  if (empresa.origemCatalogo !== "BEIJAFLOR") {
    throw new HttpError(409, "Faturamento no ERP só existe para lojas integradas ao beijaflor.");
  }
  if (!empresa.erpLoginCifrado || !empresa.erpSenhaCifrada) {
    throw new HttpError(409, "Loja sem credenciais do beijaflor ERP configuradas.");
  }
  if (pedido.status === "EM_PROCESSAMENTO" || pedido.status === "CANCELADO") {
    throw new HttpError(409, "Só pedidos aceitos podem ser faturados.");
  }
  const codigoErp = Number(pedido.erpPedidoId);
  if (pedido.statusEnvioErp !== "ENVIADO" || !Number.isInteger(codigoErp) || codigoErp <= 0) {
    throw new HttpError(409, "O pedido ainda não foi enviado ao beijaflor ERP.");
  }
  return { pedido, empresa, codigoErp };
}

const somenteNoErp = (faturado, tentativas) => !faturado && tentativas >= LIMITE_TENTATIVAS;

function resposta(pedido, erp, { faturadoEm, tentativas }) {
  const faturado = Boolean(faturadoEm) || Boolean(erp?.faturado);
  const travado = somenteNoErp(faturado, tentativas);
  return {
    pedidoId: pedido.id,
    erpPedidoId: pedido.erpPedidoId,
    faturado,
    faturadoEm: faturadoEm ? faturadoEm.toISOString() : null,
    tentativas,
    limiteTentativas: LIMITE_TENTATIVAS,
    // Tentativas esgotadas: o painel não fatura mais, só o ERP.
    somenteNoErp: travado,
    valorTotal: erp?.valorTotal ?? null,
    // false quando a grade não foi lida (ERP recusou abrir o pagamento, ou o
    // pedido já está faturado) — a tela não mostra uma grade vazia enganosa.
    gradeLida: erp?.gradeLida ?? false,
    pagamentos: erp?.pagamentos ?? [],
    totalPago: erp?.totalPago ?? null,
    restante: erp?.restante ?? null,
    bloqueio: travado ? MENSAGEM_LIMITE : (erp?.bloqueio ?? null),
  };
}

function respostaLimite(tentativas) {
  return {
    http: 409,
    corpo: {
      message: MENSAGEM_LIMITE,
      somenteNoErp: true,
      tentativas,
      limiteTentativas: LIMITE_TENTATIVAS,
    },
  };
}

// Gasta uma tentativa — num UPDATE condicional só, pra duas abas (ou duas
// instâncias da API) não passarem juntas do limite. Devolve o total gasto.
async function registrarTentativa(prisma, pedidoId) {
  const { count } = await prisma.pedido.updateMany({
    where: {
      id: pedidoId,
      erpFaturadoEm: null,
      erpFaturamentoTentativas: { lt: LIMITE_TENTATIVAS },
    },
    data: { erpFaturamentoTentativas: { increment: 1 } },
  });
  const atual = await prisma.pedido.findUnique({
    where: { id: pedidoId },
    select: { erpFaturadoEm: true, erpFaturamentoTentativas: true },
  });
  if (count === 0) {
    if (atual?.erpFaturadoEm) throw new HttpError(409, "Pedido já faturado no ERP.");
    throw new LimiteDeTentativas();
  }
  return atual.erpFaturamentoTentativas;
}

// Grava o faturamento aqui (Pedido.erpFaturadoEm) quando o ERP diz que o
// pedido está faturado — inclusive se foi faturado direto no ERP.
async function registrarFaturado(prisma, pedido) {
  if (pedido.erpFaturadoEm) return pedido.erpFaturadoEm;
  const { erpFaturadoEm } = await prisma.pedido.update({
    where: { id: pedido.id },
    data: { erpFaturadoEm: new Date() },
    select: { erpFaturadoEm: true },
  });
  return erpFaturadoEm;
}

// Consulta o pedido no ERP (situação, grade de pagamentos, motivo de bloqueio)
// pra tela mostrar antes de confirmar o faturamento.
async function consultarFaturamento(prisma, empresaId, pedidoId) {
  const { pedido, empresa, codigoErp } = await carregarPedido(prisma, empresaId, pedidoId);
  let erp;
  try {
    erp = await comSessaoDaEmpresa(empresa, (sessao) => consultarNoErp(sessao, codigoErp));
  } catch (err) {
    throw erroDoErp(err);
  }
  if (!erp) throw new HttpError(409, `Pedido nº ${codigoErp} não encontrado no beijaflor ERP.`);
  const faturadoEm = erp.faturado ? await registrarFaturado(prisma, pedido) : pedido.erpFaturadoEm;
  return resposta(pedido, erp, { faturadoEm, tentativas: pedido.erpFaturamentoTentativas });
}

// Faturamentos em andamento nesta instância — evita dois Confirmar seguidos do
// mesmo pedido (duplo clique, duas abas). Entre instâncias quem protege é a
// conferência do pedido no ERP logo antes do Confirmar.
const emAndamento = new Set();

// Fatura o pedido no ERP. Devolve { http, corpo } — o corpo traz a situação
// do pedido no ERP também nos casos de bloqueio, pra tela mostrar o motivo.
async function faturarPedido(prisma, empresaId, pedidoId) {
  const { pedido, empresa, codigoErp } = await carregarPedido(prisma, empresaId, pedidoId);
  if (pedido.erpFaturadoEm) throw new HttpError(409, "Pedido já faturado no ERP.");
  if (pedido.erpFaturamentoTentativas >= LIMITE_TENTATIVAS) {
    return respostaLimite(pedido.erpFaturamentoTentativas);
  }
  if (emAndamento.has(pedido.id)) {
    throw new HttpError(409, "O faturamento deste pedido já está em andamento.");
  }

  // Uma tentativa por chamada, mesmo quando a sessão cai e o Confirmar é
  // reenviado (o primeiro foi redirecionado pro login, não processado).
  let tentativas = pedido.erpFaturamentoTentativas;
  let contada = false;
  const antesDeConfirmar = async () => {
    if (contada) return;
    tentativas = await registrarTentativa(prisma, pedido.id);
    contada = true;
  };

  emAndamento.add(pedido.id);
  try {
    let r;
    try {
      r = await comSessaoDaEmpresa(empresa, (sessao) =>
        faturarNoErp(sessao, codigoErp, antesDeConfirmar),
      );
    } catch (err) {
      // Só chega aqui erro de antes do Confirmar (login, consulta, grade, limite).
      if (err instanceof LimiteDeTentativas) return respostaLimite(LIMITE_TENTATIVAS);
      throw erroDoErp(err);
    }

    switch (r.status) {
      case "faturado": {
        const faturadoEm = await registrarFaturado(prisma, pedido);
        return {
          http: 200,
          corpo: {
            ...resposta(pedido, r.pedido, { faturadoEm, tentativas }),
            mensagemErp: r.mensagemErp || null,
          },
        };
      }
      case "bloqueado": {
        // Já estava faturado no ERP (ex.: faturado direto por lá): só registra.
        const faturadoEm = r.pedido.faturado ? await registrarFaturado(prisma, pedido) : null;
        return {
          http: 409,
          corpo: {
            message: r.pedido.bloqueio,
            ...resposta(pedido, r.pedido, { faturadoEm, tentativas }),
          },
        };
      }
      case "nao_encontrado":
        throw new HttpError(409, `Pedido nº ${codigoErp} não encontrado no beijaflor ERP.`);
      default: {
        // recusado/incerto: a tela mostra o erro e a resposta do ERP, e não
        // deixa tentar de novo sem consultar antes. Esgotou (somenteNoErp):
        // a tela troca o botão pelo aviso de faturar direto no ERP.
        const travado = somenteNoErp(false, tentativas);
        return {
          http: 502,
          corpo: {
            message: r.erro,
            incerto: r.status === "incerto",
            mensagemErp: r.mensagemErp || null,
            tentativas,
            limiteTentativas: LIMITE_TENTATIVAS,
            somenteNoErp: travado,
          },
        };
      }
    }
  } finally {
    emAndamento.delete(pedido.id);
  }
}

module.exports = { consultarFaturamento, faturarPedido, LIMITE_TENTATIVAS };
