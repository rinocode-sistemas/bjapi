const forge = require("node-forge");
const { z } = require("zod");

// Certificado digital A1 (.pfx/.p12). O node-forge abre também os cifrados com
// algoritmos antigos, comuns nos A1 brasileiros, que o OpenSSL do Node recusa.

const { certBag, keyBag, pkcs8ShroudedKeyBag } = forge.pki.oids;

const ehDeAutoridade = (cert) => Boolean(cert.getExtension("basicConstraints")?.cA);

const itensDe = (p12, bagType) => p12.getBags({ bagType })[bagType] ?? [];

// CertificadoInvalido.campo: em qual campo do formulário o problema está.
class CertificadoInvalido extends Error {
  constructor(campo, mensagem) {
    super(mensagem);
    this.campo = campo;
  }
}

function abrir(base64, senha) {
  let asn1;
  try {
    asn1 = forge.asn1.fromDer(forge.util.decode64(base64));
  } catch {
    throw new CertificadoInvalido("certificado", "Este arquivo não é um certificado .pfx ou .p12.");
  }
  try {
    return forge.pkcs12.pkcs12FromAsn1(asn1, senha);
  } catch (err) {
    // Com a senha errada, falha a conferência ou a decifragem.
    if (/mac|password|decrypt|too few bytes|unparsed/i.test(err.message)) {
      throw new CertificadoInvalido("senha", "A senha do certificado não confere.");
    }
    throw new CertificadoInvalido("certificado", "Este arquivo não é um certificado .pfx ou .p12.");
  }
}

// { chave, certificado (com a cadeia), publico (só o da empresa), titular, validoAte },
// os três primeiros em PEM.
function lerCertificadoA1(base64, senha) {
  const p12 = abrir(base64, senha);
  const chave = [...itensDe(p12, pkcs8ShroudedKeyBag), ...itensDe(p12, keyBag)][0]?.key;
  const certs = itensDe(p12, certBag).flatMap(({ cert }) => (cert ? [cert] : []));
  const daEmpresa = certs.find((cert) => !ehDeAutoridade(cert)) ?? certs[0];
  if (!chave || !daEmpresa) {
    throw new CertificadoInvalido(
      "certificado",
      "O arquivo não traz a chave privada. Exporte o certificado A1 com a chave.",
    );
  }

  const { notAfter: validoAte } = daEmpresa.validity;
  if (validoAte < new Date()) {
    const dia = validoAte.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
    throw new CertificadoInvalido("certificado", `Este certificado venceu em ${dia}.`);
  }

  const publico = forge.pki.certificateToPem(daEmpresa);
  const cadeia = certs.filter((cert) => cert !== daEmpresa).map(forge.pki.certificateToPem);
  return {
    chave: forge.pki.privateKeyToPem(chave),
    certificado: [publico, ...cadeia].join(""),
    publico,
    // Na ICP-Brasil o nome vem como "RAZÃO SOCIAL:CNPJ", em UTF-8 que o forge não decodifica.
    titular: Buffer.from(String(daEmpresa.subject.getField("CN")?.value ?? ""), "latin1")
      .toString("utf8")
      .replace(/:\d{11}$|:[\dA-Z]{12}\d{2}$/, "")
      .trim(),
    validoAte,
  };
}

// O arquivo em base64 e a senha, como vêm do painel.
const certificadoA1Schema = z.object({
  certificado: z.string().min(1, "Escolha o arquivo do certificado.").max(200000, {
    message: "Este arquivo é grande demais para um certificado .pfx ou .p12.",
  }),
  senha: z.string().min(1, "Informe a senha do certificado.").max(200, "Senha inválida."),
});

// Para o .transform() de um schema com esses dois campos: o que não abrir vira
// erro do campo certo.
function abrirNoSchema({ certificado, senha }, ctx) {
  try {
    return lerCertificadoA1(certificado, senha);
  } catch (err) {
    if (!(err instanceof CertificadoInvalido)) throw err;
    ctx.addIssue({ code: "custom", path: [err.campo], message: err.message });
    return z.NEVER;
  }
}

module.exports = { certificadoA1Schema, abrirNoSchema };
