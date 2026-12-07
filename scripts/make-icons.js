'use strict';

// Regenerates build/icon.png (app icon) and build/trayTemplate*.png (menu bar icon). No dependencies.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = t[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
})();

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(CRC(body));
  return Buffer.concat([len, body, crc]);
}

function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const segDist = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};

// Coordinates are in a unit square. The check mark is two round-capped strokes.
const checkDist = (x, y) => Math.min(segDist(x, y, 0.28, 0.52, 0.44, 0.68), segDist(x, y, 0.44, 0.68, 0.73, 0.33));
const boxDist = (x, y, r) => {
  const qx = Math.abs(x - 0.5) - (0.5 - r);
  const qy = Math.abs(y - 0.5) - (0.5 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
};

function render(size, color) {
  const ss = size >= 256 ? 3 : 4;
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let a = 0;
      let rr = 0;
      let gg = 0;
      let bb = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const [r, g, b, alpha] = color((x + (sx + 0.5) / ss) / size, (y + (sy + 0.5) / ss) / size);
          a += alpha;
          rr += r * alpha;
          gg += g * alpha;
          bb += b * alpha;
        }
      }
      const i = (y * size + x) * 4;
      const n = ss * ss;
      if (a > 0) {
        out[i] = Math.round(rr / a);
        out[i + 1] = Math.round(gg / a);
        out[i + 2] = Math.round(bb / a);
      }
      out[i + 3] = Math.round((a / n) * 255);
    }
  }
  return png(size, out);
}

const appIcon = (x, y) => {
  // macOS icon grid: the shape fills about 80% of the canvas.
  const ux = (x - 0.1) / 0.8;
  const uy = (y - 0.1) / 0.8;
  if (ux < 0 || uy < 0 || ux > 1 || uy > 1 || boxDist(ux, uy, 0.225) > 0) return [0, 0, 0, 0];
  if (checkDist(ux, uy) < 0.055) return [255, 255, 255, 1];
  return [Math.round(24 + 10 * uy), Math.round(98 + 22 * uy), Math.round(168 + 30 * uy), 1];
};

const trayIcon = (x, y) => {
  const ring = Math.abs(boxDist(x, y, 0.3)) < 0.055 ? 1 : 0;
  const tick = checkDist(x, y) < 0.065 ? 1 : 0;
  return [0, 0, 0, Math.max(ring, tick)];
};

const dir = path.join(__dirname, '..', 'build');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'icon.png'), render(1024, appIcon));
fs.writeFileSync(path.join(dir, 'trayTemplate.png'), render(18, trayIcon));
fs.writeFileSync(path.join(dir, 'trayTemplate@2x.png'), render(36, trayIcon));
console.log('Wrote icons to', dir);
