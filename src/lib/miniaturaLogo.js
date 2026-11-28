// Miniatura quadrada da logo (128x128, recorte central, PNG) — o mesmo que o
// painel gera no navegador (front: lib/imagem.ts gerarThumbnailQuadrado),
// mas pra logo que chega pela API externa, onde não há navegador.
//
// `sharp` é OPCIONAL: se estiver instalado (npm install sharp), gera a
// miniatura de verdade; se não, a própria logo é usada como miniatura — a
// vitrine exibe com object-contain, então continua correto, só mais pesado.
let sharp = null;
try {
  sharp = require("sharp");
} catch {
  sharp = null;
}

const TAMANHO = 128;

async function gerarMiniaturaLogo(buffer, contentType) {
  if (sharp) {
    try {
      const png = await sharp(buffer)
        .resize(TAMANHO, TAMANHO, { fit: "cover", position: "centre" })
        .png()
        .toBuffer();
      return { buffer: png, contentType: "image/png" };
    } catch (err) {
      console.error("[logo] falha ao gerar miniatura, usando a logo original:", err.message);
    }
  }
  return { buffer, contentType };
}

module.exports = { gerarMiniaturaLogo };
