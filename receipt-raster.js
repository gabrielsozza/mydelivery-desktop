'use strict';

// Print the same Chromium document as the OS driver, at eight thermal dots/mm.
// Capture bounded strips so a long order never needs a full-page bitmap.
async function receiptRaster(contents, paperWidth, cut, cssHeight, html) {
  const dots = paperWidth === 58 ? 384 : 576;
  const stride = dots / 8;
  const scale = 203.2 / 96;
  const heightDots = Math.ceil(cssHeight * scale);
  if (!Number.isSafeInteger(heightDots) || heightDots < 1 || cssHeight > 100000)
    throw Error('Não foi possível medir a comanda para impressão.');
  const chunks = [Buffer.from([27, 64])];
  for (let y = 0; y < heightDots; y += 480) {
    const rows = Math.min(480, heightDots - y);
    // capturePage keeps a hidden Electron window painting on Windows.
    // Translate the rendered sheet so every tile uses the same visible viewport.
    const style = 'body{transform-origin:top left;transform:matrix(' + scale + ',0,0,' + scale + ',0,' + (-y) + ')}';
    const tileDocument = html.replace('</style>',style+'</style>');
    await contents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(tileDocument));
    const image = await contents.capturePage({x:0,y:0,width:dots,height:rows}, {stayHidden:true});
    if (image.isEmpty()) throw Error('Não foi possível desenhar a comanda.');
    const pixels = image.resize({ width: dots, height: rows, quality: 'best' }).toBitmap();
    if (pixels.length !== dots * rows * 4) throw Error('Tamanho de imagem da comanda inválido.');
    const ink = Buffer.alloc(stride * rows);
    for (let p = 0; p < dots * rows; p++) {
      // Chromium paints the document in grayscale on an opaque white body.
      if (pixels[p * 4] < 160) ink[p >> 3] |= 128 >> (p & 7);
    }
    // The printer can consume short bands even when Chromium captured a larger tile.
    for (let row = 0; row < rows; row += 192) {
      const band = Math.min(192, rows - row);
      chunks.push(Buffer.from([29,118,48,0,stride,0,band,0]), ink.subarray(row * stride,(row + band) * stride));
    }
  }
  if (cut) chunks.push(Buffer.from([29, 86, 66, 0]));
  return Buffer.concat(chunks);
}

module.exports = { receiptRaster };
