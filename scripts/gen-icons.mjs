/**
 * Generate the extension's toolbar / store icons.
 *
 *   node scripts/gen-icons.mjs
 *
 * WHY THIS EXISTS
 * The manifest shipped with no `icons` key and no `action.default_icon`, so
 * Chrome drew the generic grey puzzle piece — in the toolbar, on the extensions
 * page, and in the Web Store listing. For an extension whose entire proposition
 * is "a security team put this on your browser deliberately", an unbranded
 * puzzle piece is the single most expensive pixel in the product: it is what a
 * suspicious employee sees before they read a word of the description.
 *
 * WHY IT RASTERISES RATHER THAN SCALES A SOURCE IMAGE
 * The brand mark (`Dragox.Frontend/public/logo.png`) is a 376×531 portrait
 * illustration. Box-downsampling it to 16×16 turns the tower into four grey
 * smudges — small icons have to be DRAWN small, not shrunk. So the silhouette
 * is described once as geometry and rendered per size, with 4× supersampling,
 * which keeps the 16px edge crisp instead of muddy.
 *
 * WHY NO IMAGE DEPENDENCY
 * PNG encoding is zlib plus a CRC, both of which Node ships. Adding sharp (a
 * native build) to an extension that otherwise has no toolchain would cost more
 * than the 60 lines below.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

/* ── Brand ────────────────────────────────────────────────────────────────
 * Sampled from the product mark rather than guessed, so the extension is the
 * same navy as the console it reports to. */
const NAVY = [0x13, 0x33, 0x4c];
const STEEL = [0x7c, 0x9b, 0xb2]; // the mark's steel face, lifted to read on navy
const WHITE = [0xff, 0xff, 0xff];

/**
 * The watchtower, in a 100×100 design space: an upward chevron roof over a body
 * that flares toward the base, split by a lit central seam.
 *
 * The product mark carries a second, narrower chevron between the two — its
 * gallery. It is deliberately NOT reproduced here. At 16px a third band turns
 * the silhouette into a stack of diagonal stripes and the tower stops reading
 * as a tower; simplifying toward the base shape is what an icon is FOR, and the
 * three features kept below are the ones that survive the reduction.
 */
const ROOF = [[10, 34], [50, 10], [90, 34], [90, 48], [50, 24], [10, 48]];
/**
 * ONE tapered shaft, not a neck plus a body. Drawn as two stacked pieces the
 * silhouette gained a step at the join and read as a crane; a single trapezoid
 * running from under the roof apex to the base is the tower the mark actually
 * is, and it needs no bridging part to hold together.
 */
const TOWER = [[39, 24], [61, 24], [83, 92], [17, 92]];
/** The seam is the plate showing through, which is what makes it read as lit. */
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

/** Signed-distance test for the rounded plate, in 0..100 space. */
const inPlate = (x, y, r) => {
  const dx = Math.abs(x - 50) - (50 - r);
  const dy = Math.abs(y - 50) - (50 - r);
  if (dx <= 0 || dy <= 0) return Math.max(dx, dy) <= 0 || Math.min(dx, dy) <= 0;
  return dx * dx + dy * dy <= r * r;
};

/** Paint one sample point, painter's order, or null for transparent. */
function sample(x, y, radius) {
  if (!inPlate(x, y, radius)) return null;
  const onTower = inPoly(x, y, ROOF) || inPoly(x, y, TOWER);
  if (!onTower) return NAVY;
  // The seam is cut back OUT of the tower, so it is the plate colour.
  if (inPoly(x, y, SEAM)) return NAVY;
  // Two-tone split, exactly as the product mark divides its faces.
  return x < 50 ? STEEL : WHITE;
}

/** Render at `size`, supersampled `ss`× on each axis. */
function render(size, ss = 4) {
  // Corner radius tracks the size: a 16px icon with a 22% radius reads as a
  // circle, and Chrome already sits it in its own rounded slot.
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
      // Premultiply-safe: colour is averaged over COVERED samples only, so a
      // partly covered edge pixel keeps the mark's colour and varies only alpha.
      const cov = a / 255;
      px[i] = cov ? Math.round(r / cov) : 0;
      px[i + 1] = cov ? Math.round(g / cov) : 0;
      px[i + 2] = cov ? Math.round(b / cov) : 0;
      px[i + 3] = Math.round(a / n);
    }
  }
  return px;
}

/* ── PNG container ─────────────────────────────────────────────────────── */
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
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // RGBA
  // Filter byte 0 per scanline: these are tiny, and an unfiltered image is one
  // fewer thing that can be wrong in a file no test opens.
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
