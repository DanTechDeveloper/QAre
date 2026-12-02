/* Off-thread QR decoder worker using vendored jsQR. */
"use strict";

importScripts("/receiver-core.js", "/jsqr.min.js");

let canvas = null;
let ctx = null;

function decodePixels(data, width, height) {
  const code = jsQR(data, width, height, { inversionAttempts: "dontInvert" });
  return {
    text: code && code.data ? code.data : null,
    box: QRCore.boxFromLocation(code && code.location),
  };
}

self.onmessage = function (event) {
  const msg = event.data;
  const id = msg.id;
  try {
    if (msg.bitmap) {
      if (typeof OffscreenCanvas === "undefined") {
        self.postMessage({ id, error: "no-offscreen" });
        return;
      }
      const size = msg.size;
      if (!canvas) {
        canvas = new OffscreenCanvas(size, size);
        ctx = canvas.getContext("2d", { willReadFrequently: true });
      } else if (canvas.width !== size || canvas.height !== size) {
        canvas.width = size;
        canvas.height = size;
      }
      if (!ctx) {
        self.postMessage({ id, error: "no-offscreen" });
        return;
      }
      ctx.drawImage(msg.bitmap, 0, 0, size, size);
      const image = ctx.getImageData(0, 0, size, size);
      const result = decodePixels(image.data, size, size);
      self.postMessage({ id, text: result.text, box: result.box });
      return;
    }

    const data = new Uint8ClampedArray(msg.buffer);
    const result = decodePixels(data, msg.width, msg.height);
    self.postMessage({ id, text: result.text, box: result.box });
  } catch (error) {
    self.postMessage({ id, text: null, box: null, error: String(error) });
  } finally {
    if (msg.bitmap && typeof msg.bitmap.close === "function") {
      msg.bitmap.close();
    }
  }
};
