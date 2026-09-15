import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const NAVY = [0x13, 0x33, 0x4c];
const STEEL = [0x7c, 0x9b, 0xb2];
const WHITE = [0xff, 0xff, 0xff];
const ROOF = [[10, 34], [50, 10], [90, 34], [90, 48], [50, 24], [10, 48]];
const TOWER = [[39, 24], [61, 24], [83, 92], [17, 92]];
const SEAM = [[46.8, 14], [53.2, 14], [53.2, 92], [46.8, 92]];

const inPoly = (x, y, poly) => {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
};

const inPlate = (x, y, r) => {
  const dx = Math.abs(x - 50) - (50 - r);
  const dy = Math.abs(y - 50) - (50 - r);
  if (dx <= 0 || dy <= 0) return Math.max(dx, dy) <= 0 || Math.min(dx, dy) <= 0;
  return dx * dx + dy * dy <= r * r;
};

function sample(x, y, radius) {
  if (!inPlate(x, y, radius)) return null;
  const onTower = inPoly(x, y, ROOF) || inPoly(x, y, TOWER);
  if (!onTower) return NAVY;
  // The seam is cut back OUT of the tower, so it is the plate colour.
  if (inPoly(x, y, SEAM)) return NAVY;
  return x < 50 ? STEEL : WHITE;
}

function render(size, ss = 4) {
  const radius = size <= 16 ? 14 : size <= 32 ? 18 : 22;
  const px = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let pxi = 0; pxi < size; pxi++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = ((pxi + (sx + 0.5) / ss) / size) * 100;
          const y = ((py + (sy + 0.5) / ss) / size) * 100;
          const c = sample(x, y, radius);
          if (c) { r += c[0]; g += c[1]; b += c[2]; a += 255; }
        }
      }
      const n = ss * ss;
      const i = (py * size + pxi) * 4;
      const cov = a / 255;
      px[i] = cov ? Math.round(r / cov) : 0;
      px[i + 1] = cov ? Math.round(g / cov) : 0;
      px[i + 2] = cov ? Math.round(b / cov) : 0;
      px[i + 3] = Math.round(a / n);
    }
  }
  return px;
}

const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return (buf) => {
    let c = -1;
    for (const byte of buf) c = t[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  };
})();

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(CRC(body));
  return Buffer.concat([len, body, crc]);
}

function png(size, px) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const dir = new URL('../icons/', import.meta.url);
mkdirSync(dir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const file = new URL(`icon${size}.png`, dir);
  writeFileSync(file, png(size, render(size)));
  console.log(`  ✓ icons/icon${size}.png`);
}
