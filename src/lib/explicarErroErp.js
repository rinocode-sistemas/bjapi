// Traduz o erro que o beijaflor devolveu no envio do pedido (Pedido.erpErro,
// gravado como veio) pra uma explicação que a loja entenda: o que houve, por
// quê e o que fazer. Calculado na leitura, e não gravado: assim vale também
// pros pedidos antigos, e o produto desativado aparece pelo nome assim que a
// sincronização disparada depois do envio trouxer o cadastro novo.
//
// Os textos do ERP são os que o próprio beijaflor usa ("Este Produto Foi
// Descontinuado.", "Produto: (10)-BATATA com estoque insuficiente. ...").

const LANCAR_NO_ERP = "lance o pedido direto no ERP";
// Quando a frase já falou do ERP.
const LANCAR_LA = "lance o pedido por lá";

const comPonto = (s) => (/[.!?…]$/.test(s) ? s : `${s}.`);

const nomeDoItem = (i) => `"${i.descricao}" (código ${i.produtoCodigo})`;

function emLista(nomes) {
  if (nomes.length <= 1) return nomes.join("");
  return `${nomes.slice(0, -1).join(", ")} e ${nomes[nomes.length - 1]}`;
}

// Um item por produto: o mesmo produto pode vir em várias linhas (opcionais).
function itensUnicos(itens) {
  return [...new Map(itens.map((i) => [i.produtoCodigo, i])).values()];
}

// Produtos do pedido que não estão mais à venda no cadastro sincronizado.
// "Descontinuado" não vem na sincronização: o ERP pode recusar um produto que
// aqui ainda consta como ativo.
function foraDoCadastro(itens, produtos) {
  const desativados = [];
  const inexistentes = [];
  for (const item of itens) {
    const produto = produtos.get(item.produtoCodigo);
    if (!produto) inexistentes.push(item);
    else if (!produto.ativo) desativados.push(item);
  }
  return { desativados, inexistentes };
}

function descreverForaDoCadastro({ desativados, inexistentes }) {
  const frases = [];
  if (desativados.length > 0) {
    const verbo = desativados.length === 1 ? "está desativado" : "estão desativados";
    frases.push(`${emLista(desativados.map(nomeDoItem))} ${verbo} no ERP.`);
  }
  if (inexistentes.length > 0) {
    const verbo = inexistentes.length === 1 ? "não existe mais" : "não existem mais";
    frases.push(`${emLista(inexistentes.map(nomeDoItem))} ${verbo} no cadastro.`);
  }
  return frases.join(" ");
}

function explicarProduto(mensagem, itens, produtos) {
  const orientacao = `Reative o produto no ERP ou combine a troca com o cliente e ${LANCAR_LA}.`;
  const titulo = "Produto desativado, descontinuado ou excluído no ERP";

  // Algumas mensagens dizem o código ("Produto não encontrado - Codigo 10 - ...").
  const codigo = Number(/c[oó]digo\s*:?\s*(\d+)/i.exec(mensagem)?.[1]);
  const citado = itens.find((i) => i.produtoCodigo === codigo);
  if (citado) return { titulo, motivo: `O ERP recusou ${nomeDoItem(citado)}.`, orientacao };

  const fora = descreverForaDoCadastro(foraDoCadastro(itens, produtos));
  if (fora) return { titulo, motivo: fora, orientacao };
  if (itens.length === 1) {
    return { titulo, motivo: `O ERP recusou ${nomeDoItem(itens[0])}.`, orientacao };
  }
  return {
    titulo,
    motivo: "O ERP recusou um dos produtos deste pedido, mas não disse qual.",
    orientacao: `Confira no cadastro do ERP os produtos do pedido. Depois, reative o produto ou combine a troca com o cliente e ${LANCAR_LA}.`,
  };
}

// Na ordem: vale a primeira que casar.
const REGRAS = [
  {
    quando: /estoque insuficiente/i,
    explicar: ({ mensagem }) => ({
      titulo: "Produto sem estoque no ERP",
      motivo: comPonto(mensagem),
      orientacao: `Acerte o estoque no ERP e ${LANCAR_LA}.`,
    }),
  },
  {
    quando: /produto.*(descontinuad|inativ|desativad|exclu[ií]d|n[ãa]o (foi )?(encontrad|cadastrad|existe))/i,
    explicar: ({ mensagem, itens, produtos }) => explicarProduto(mensagem, itens, produtos),
  },
  {
    quando: /(cpf|cnpj).*inv[aá]lid/i,
    explicar: () => ({
      titulo: "CPF/CNPJ do cliente inválido",
      motivo: "O ERP não aceitou o CPF/CNPJ que o cliente digitou no pedido.",
      orientacao: `Confirme o número com o cliente e ${LANCAR_NO_ERP}.`,
    }),
  },
  {
    quando: /caixa (n[ãa]o (est[áa] )?aberto|fechado)/i,
    explicar: () => ({
      titulo: "Caixa fechado no ERP",
      motivo: "O usuário do ERP usado pela loja está com o caixa fechado.",
      orientacao: `Abra o caixa no ERP e ${LANCAR_LA}.`,
    }),
  },
  {
    quando: /forma de pagamento.*n[ãa]o encontrada/i,
    explicar: () => ({
      titulo: "Forma de pagamento não existe no ERP",
      motivo: "A forma de pagamento escolhida pelo cliente não foi encontrada no ERP.",
      orientacao: `Sincronize a loja em "Autenticação", confira as formas de pagamento e ${LANCAR_NO_ERP}.`,
    }),
  },
  {
    quando: /vendedor.*n[ãa]o encontrado/i,
    explicar: () => ({
      titulo: "Vendedor não existe no ERP",
      motivo: "O vendedor padrão da loja não foi encontrado no ERP.",
      orientacao: `Escolha outro vendedor padrão em "Configurações", no menu, e ${LANCAR_NO_ERP}.`,
    }),
  },
  {
    quando: /n[ãa]o foi poss[ií]vel autenticar|ao autenticar|sem credenciais|token|usu[aá]rio ou senha/i,
    explicar: () => ({
      titulo: "A loja não conseguiu entrar no ERP",
      motivo:
        "O login do beijaflor ERP salvo na loja não funcionou: a senha pode ter mudado ou o ERP estava fora do ar.",
      orientacao: `Confira o login em "Autenticação", no menu, e ${LANCAR_NO_ERP}.`,
    }),
  },
  {
    // A conexão nem abriu: o ERP não recebeu nada.
    quando: /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH/,
    explicar: () => ({
      titulo: "Sem conexão com o ERP",
      motivo: "A loja não conseguiu se conectar ao beijaflor ERP na hora do envio.",
      orientacao: `Quando o ERP voltar, ${LANCAR_LA}.`,
    }),
  },
  {
    // Sem resposta, o pedido pode ter sido gravado lá: lançar de novo sem
    // olhar duplicaria a venda.
    quando: /demorou demais|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|resposta inesperada/i,
    explicar: () => ({
      titulo: "O ERP não confirmou o pedido",
      motivo: "O envio ficou sem confirmação do beijaflor ERP, e o pedido pode ter sido gravado lá.",
      orientacao: "Procure o pedido no ERP pelo nome do cliente e só lance se ele não estiver lá.",
    }),
  },
  {
    // Erro interno do servidor do ERP (Entity Framework), sem o motivo.
    quando: /inner exception|an error (has )?occurred|sem dizer o motivo \(HTTP 5/i,
    explicar: ({ itens, produtos }) => {
      const fora = descreverForaDoCadastro(foraDoCadastro(itens, produtos));
      return {
        titulo: "O ERP deu erro ao gravar o pedido",
        motivo: fora
          ? `O ERP não informou o motivo, mas a causa provável é esta: ${fora}`
          : "O ERP teve um erro interno e não informou o motivo.",
        orientacao: `Confira no ERP se o pedido chegou. Se não chegou, ${LANCAR_LA}.`,
      };
    },
  },
];

/**
 * @param {string|null} mensagem Pedido.erpErro
 * @param {{produtoCodigo: number, descricao: string}[]} itens do pedido
 * @param {Map<number, {ativo: boolean}>} produtos cadastro atual, por código
 * @returns {{titulo: string, motivo: string, orientacao: string}}
 */
function explicarErroErp(mensagem, itens, produtos) {
  const texto = String(mensagem ?? "").trim();
  const contexto = { mensagem: texto, itens: itensUnicos(itens), produtos };
  const regra = REGRAS.find((r) => r.quando.test(texto));
  if (regra) return regra.explicar(contexto);
  return {
    titulo: "O ERP recusou o pedido",
    motivo: texto ? comPonto(texto) : "O ERP não informou o motivo.",
    orientacao: `Resolva no ERP e ${LANCAR_LA}.`,
  };
}

module.exports = { explicarErroErp };
