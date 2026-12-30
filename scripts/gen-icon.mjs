import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.resolve(__dirname, '../assets/icon.png');
fs.mkdirSync(path.dirname(outPath), { recursive: true });

const W = 256;
const H = 256;
const raw = Buffer.alloc((W * 4 + 1) * H);

function setPixel(x, y, r, g, b, a) {
  if (x < 0 || x >= W || y < 0 || y >= H) return;
  const idx = y * (W * 4 + 1) + 1 + x * 4;
  raw[idx] = r;
  raw[idx + 1] = g;
  raw[idx + 2] = b;
  raw[idx + 3] = a;
}

function inRoundedRect(x, y, x0, y0, w, h, rad) {
  if (x < x0 || x >= x0 + w || y < y0 || y >= y0 + h) return false;
  const rx = Math.max(x0 + rad - x, 0, x - (x0 + w - rad - 1));
  const ry = Math.max(y0 + rad - y, 0, y - (y0 + h - rad - 1));
  return rx * rx + ry * ry <= rad * rad;
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  let t = l2 === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  const nx = x1 + t * dx;
  const ny = y1 + t * dy;
  return Math.hypot(px - nx, py - ny);
}

for (let y = 0; y < H; y++) {
  raw[y * (W * 4 + 1)] = 0; // filter type 0
  for (let x = 0; x < W; x++) {
    if (!inRoundedRect(x, y, 12, 12, 232, 232, 52)) {
      setPixel(x, y, 0, 0, 0, 0);
      continue;
    }
    // Smooth indigo-blue gradient background
    const t = (x + y) / (W + H);
    let r = Math.round(37 + t * 30);
    let g = Math.round(99 - t * 35);
    let b = Math.round(235 - t * 18);

    // Draw bold geometric "A" on left-center
    const dLeft = distToSegment(x, y, 102, 68, 58, 184);
    const dRight = distToSegment(x, y, 102, 68, 146, 184);
    const dBar = distToSegment(x, y, 74, 148, 130, 148);
    // Draw "+" on upper-right
    const dPlusH = distToSegment(x, y, 158, 110, 206, 110);
    const dPlusV = distToSegment(x, y, 182, 86, 182, 134);

    if (dLeft <= 11 || dRight <= 11 || dBar <= 9.5) {
      r = 255; g = 255; b = 255;
    } else if (dPlusH <= 9 || dPlusV <= 9) {
      r = 125; g = 211; b = 252; // bright sky-blue accent
    }
    setPixel(x, y, r, g, b, 255);
  }
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);

fs.writeFileSync(outPath, png);
console.log('Generated icon:', outPath, png.length, 'bytes');
