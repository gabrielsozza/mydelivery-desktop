'use strict';

// Print the same Chromium document as the OS driver, at eight thermal dots/mm.
// Capture bounded strips so a long order never needs a full-page bitmap.
async function receiptRaster(contents, paperWidth, cut) {
  const { nativeImage } = require('electron');
  const inspector = contents.debugger;
  const dots = paperWidth === 58 ? 384 : 576;
  const stride = dots / 8;
  const cssWidth = Math.ceil(dots * 96 / 203.2);
  const chunks = [Buffer.from([27, 64])];
  inspector.attach('1.3');
  try {
    await inspector.sendCommand('Emulation.setDeviceMetricsOverride', {
      width: 480, height: 600, deviceScaleFactor: 2, mobile: false
    });
    const { root } = await inspector.sendCommand('DOM.getDocument');
    const { nodeId } = await inspector.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: 'body' });
    const { model } = await inspector.sendCommand('DOM.getBoxModel', { nodeId });
    if (!Number.isSafeInteger(model.height) || model.height < 1 || model.height > 100000)
      throw Error('Não foi possível medir a comanda para impressão.');
    const atDot = y => Math.round(y * dots / cssWidth);
    for (let y = 0; y < model.height; y += 768) {
      const height = Math.min(768, model.height - y);
      const rows = atDot(y + height) - atDot(y);
      const { data } = await inspector.sendCommand('Page.captureScreenshot', {
        format: 'png', captureBeyondViewport: true,
        clip: { x: 0, y, width: cssWidth, height, scale: 1 }
      });
      const image = nativeImage.createFromBuffer(Buffer.from(data, 'base64'));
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
  } finally {
    if (inspector.isAttached()) {
      try { await inspector.sendCommand('Emulation.clearDeviceMetricsOverride'); }
      finally { inspector.detach(); }
    }
  }
  if (cut) chunks.push(Buffer.from([29, 86, 66, 0]));
  return Buffer.concat(chunks);
}

module.exports = { receiptRaster };
