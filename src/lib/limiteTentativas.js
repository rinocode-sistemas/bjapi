// Limite de falhas por chave (ex.: senhas erradas por login), em memória.
// Na Vercel cada instância tem o próprio contador, que some quando ela é
// reciclada: segura tentativas em série contra um login, não um ataque
// distribuído.
const LIMPAR_ACIMA_DE = 10000;

function criarLimiteDeTentativas({ maximo, janelaMs }) {
  const falhas = new Map(); // chave → { quantidade, inicio }

  const vencido = (registro) => Date.now() - registro.inicio >= janelaMs;

  function atual(chave) {
    const registro = falhas.get(chave);
    if (registro && vencido(registro)) {
      falhas.delete(chave);
      return null;
    }
    return registro ?? null;
  }

  return {
    /** Milissegundos até liberar de novo; 0 = liberado. */
    bloqueadoPor(chave) {
      const registro = atual(chave);
      return registro && registro.quantidade >= maximo ? janelaMs - (Date.now() - registro.inicio) : 0;
    },
    registrarFalha(chave) {
      const registro = atual(chave);
      if (registro) {
        registro.quantidade++;
        return;
      }
      // Chaves inventadas aos milhares não podem crescer o Map sem fim.
      if (falhas.size >= LIMPAR_ACIMA_DE) {
        for (const [k, r] of falhas) if (vencido(r)) falhas.delete(k);
      }
      falhas.set(chave, { quantidade: 1, inicio: Date.now() });
    },
    limpar(chave) {
      falhas.delete(chave);
    },
  };
}

module.exports = { criarLimiteDeTentativas };
