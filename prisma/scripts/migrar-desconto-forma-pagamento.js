// Migração de dados (rodar UMA vez por ambiente, depois do `prisma db push`):
//   node prisma/scripts/migrar-desconto-forma-pagamento.js
//
// Regra antiga: Empresa.descontoFormaPagamento ("PIX" | "DIN" | "AMBOS")
// dava desconto às formas de pagamento com esse CÓDIGO.
// Regra nova: o lojista marca cada forma (FormaPagamento.descontoEspecial).
//
// O script marca as formas que a regra antiga cobria e limpa a coluna
// legada — idempotente: rodar de novo não muda nada (não sobra empresa com a
// coluna preenchida). O percentual (Empresa.descontoPercentual) continua igual.
require("dotenv").config();
const { PrismaClient } = require("@prisma/client");

const prisma = new PrismaClient();

const CODIGOS_POR_REGRA = { PIX: ["PIX"], DIN: ["DIN"], AMBOS: ["PIX", "DIN"] };

async function main() {
  const empresas = await prisma.empresa.findMany({
    where: { descontoFormaPagamento: { not: null } },
    select: { id: true, slug: true, descontoFormaPagamento: true },
  });

  if (empresas.length === 0) {
    console.log("Nada a migrar — nenhuma empresa usa a regra antiga.");
    return;
  }

  for (const empresa of empresas) {
    const codigos = CODIGOS_POR_REGRA[empresa.descontoFormaPagamento] ?? [];
    const [marcadas] = await prisma.$transaction([
      prisma.formaPagamento.updateMany({
        where: { empresaId: empresa.id, codigo: { in: codigos } },
        data: { descontoEspecial: true },
      }),
      prisma.empresa.update({ where: { id: empresa.id }, data: { descontoFormaPagamento: null } }),
    ]);
    console.log(
      `${empresa.slug}: regra "${empresa.descontoFormaPagamento}" → ${marcadas.count} forma(s) marcada(s) (${codigos.join(", ")}).`,
    );
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
