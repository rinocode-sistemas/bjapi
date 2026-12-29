const apenasDigitos = (valor) => String(valor ?? "").replace(/\D/g, "");

function digitoVerificador(digitos, pesos) {
  const resto = pesos.reduce((soma, peso, i) => soma + Number(digitos[i]) * peso, 0) % 11;
  return resto < 2 ? 0 : 11 - resto;
}

const PESOS_CNPJ = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];

// CPF ou CNPJ com os dígitos verificadores certos, com ou sem pontuação. O ERP
// recusa o pedido com documento errado, então ele não pode nem entrar aqui.
// Mesma regra do checkout (front/src/lib/documento.ts).
function cpfCnpjValido(valor) {
  const d = apenasDigitos(valor);
  if (/^(\d)\1*$/.test(d)) return false;
  if (d.length === 11) {
    return (
      digitoVerificador(d, [10, 9, 8, 7, 6, 5, 4, 3, 2]) === Number(d[9]) &&
      digitoVerificador(d, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]) === Number(d[10])
    );
  }
  if (d.length === 14) {
    return (
      digitoVerificador(d, PESOS_CNPJ.slice(1)) === Number(d[12]) &&
      digitoVerificador(d, PESOS_CNPJ) === Number(d[13])
    );
  }
  return false;
}

module.exports = { apenasDigitos, cpfCnpjValido };
