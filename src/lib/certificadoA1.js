const forge = require("node-forge");
const { z } = require("zod");

// Certificado digital A1: o .pfx/.p12 com a senha, ou o certificado (.pem) e a
// chave (.key) já separados, como outros sistemas guardam. O node-forge abre
// também os .pfx cifrados com algoritmos antigos, comuns nos A1 brasileiros, que
// o OpenSSL do Node recusa.

const { certBag, keyBag, pkcs8ShroudedKeyBag } = forge.pki.oids;

const CERTIFICADOS_PEM = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
const CHAVE_PEM = /-----BEGIN ((?:RSA |ENCRYPTED )?PRIVATE KEY)-----[\s\S]+?-----END \1-----/;

const NAO_E_CERTIFICADO =
  "Este arquivo não é um certificado. Escolha o .pfx, ou o .pem e o .key juntos.";

const ehPem = (texto) => texto.includes("-----BEGIN ");

const itensDe = (p12, bagType) => p12.getBags({ bagType })[bagType] ?? [];

// CertificadoInvalido.campo: em qual campo do formulário o problema está.
class CertificadoInvalido extends Error {
  constructor(campo, mensagem) {
    super(mensagem);
    this.campo = campo;
  }
}

function abrirPfx(binario, senha) {
  let asn1;
  try {
    asn1 = forge.asn1.fromDer(binario);
  } catch {
    throw new CertificadoInvalido("certificado", NAO_E_CERTIFICADO);
  }
  if (!senha) throw new CertificadoInvalido("senha", "Informe a senha do certificado.");
  let p12;
  try {
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, senha);
  } catch (err) {
    // Com a senha errada, falha a conferência ou a decifragem.
    if (/mac|password|decrypt|too few bytes|unparsed/i.test(err.message)) {
      throw new CertificadoInvalido("senha", "A senha do certificado não confere.");
    }
    throw new CertificadoInvalido("certificado", NAO_E_CERTIFICADO);
  }
  const chave = [...itensDe(p12, pkcs8ShroudedKeyBag), ...itensDe(p12, keyBag)][0]?.key;
  const certs = itensDe(p12, certBag).flatMap(({ cert }) => (cert ? [cert] : []));
  if (!chave || !certs.length) {
    throw new CertificadoInvalido(
      "certificado",
      "O arquivo não traz a chave privada. Exporte o certificado A1 com a chave.",
    );
  }
  return { chave, certs };
}

function abrirChavePem(pem, senha) {
  const cifrada = pem.includes("ENCRYPTED");
  if (cifrada && !senha) {
    throw new CertificadoInvalido("senha", "Esta chave (.key) tem senha. Informe a senha.");
  }
  let chave = null;
  try {
    chave = cifrada ? forge.pki.decryptRsaPrivateKey(pem, senha) : forge.pki.privateKeyFromPem(pem);
  } catch {
    // Fica null: o motivo mais provável está abaixo.
  }
  if (chave) return chave;
  throw cifrada
    ? new CertificadoInvalido("senha", "A senha da chave (.key) não confere.")
    : new CertificadoInvalido("certificado", "O arquivo da chave (.key) está danificado.");
}

function abrirPem(texto, senha) {
  const chavePem = texto.match(CHAVE_PEM)?.[0];
  const certsPem = texto.match(CERTIFICADOS_PEM) ?? [];
  if (!chavePem && !certsPem.length) {
    throw new CertificadoInvalido("certificado", NAO_E_CERTIFICADO);
  }
  if (!chavePem || !certsPem.length) {
    const falta = chavePem ? "o certificado (.pem)" : "a chave (.key)";
    throw new CertificadoInvalido("certificado", `Falta escolher ${falta}.`);
  }
  let certs;
  try {
    certs = certsPem.map((pem) => forge.pki.certificateFromPem(pem));
  } catch {
    throw new CertificadoInvalido(
      "certificado",
      "O arquivo do certificado (.pem) está danificado.",
    );
  }
  return { chave: abrirChavePem(chavePem, senha), certs };
}

// `certificado` e `chave`: os arquivos em base64, em qualquer ordem. Sem `chave`,
// o primeiro traz os dois. Devolve
// { chave, certificado (com a cadeia), publico (só o da empresa), titular, validoAte },
// os três primeiros em PEM.
function lerCertificadoA1(arquivos, senha) {
  const conteudos = arquivos.map((base64) => Buffer.from(base64, "base64").toString("latin1"));
  const emPem = conteudos.every(ehPem);
  if (!emPem && conteudos.length > 1) {
    throw new CertificadoInvalido(
      "certificado",
      "Escolha só o .pfx, ou então o .pem e o .key juntos.",
    );
  }
  const { chave, certs } = emPem
    ? abrirPem(conteudos.join("\n"), senha)
    : abrirPfx(conteudos[0], senha);

  // Os outros, se houver, são da autoridade que emitiu.
  const daEmpresa = certs.find((cert) => cert.publicKey.n.equals(chave.n));
  if (!daEmpresa) {
    throw new CertificadoInvalido("certificado", "A chave não é deste certificado.");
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

// Os arquivos em base64 e a senha, como vêm do painel. O .pem e o .key não costumam
// ter senha; se faltar para um arquivo que tem, quem avisa é a leitura.
const arquivo = z.string().max(200000, "Este arquivo é grande demais para um certificado.");
const certificadoA1Schema = z.object({
  certificado: arquivo.min(1, "Escolha o arquivo do certificado."),
  chave: arquivo.optional(),
  senha: z.string().max(200, "Senha inválida.").optional(),
});

// Para o .transform() de um schema com esses campos: o que não abrir vira erro do
// campo certo.
function abrirNoSchema({ certificado, chave, senha }, ctx) {
  try {
    return lerCertificadoA1([certificado, ...(chave ? [chave] : [])], senha);
  } catch (err) {
    if (!(err instanceof CertificadoInvalido)) throw err;
    ctx.addIssue({ code: "custom", path: [err.campo], message: err.message });
    return z.NEVER;
  }
}

module.exports = { certificadoA1Schema, abrirNoSchema };
