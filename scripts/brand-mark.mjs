import { deflateSync } from 'node:zlib';

export const NAVY = [0x0e, 0x22, 0x35];
export const LIGHT = { ink: NAVY, stop: [0xd2, 0x1f, 0x35] };
export const CONSOLE = { ink: [0xf2, 0xf6, 0xfc], stop: [0xff, 0x5a, 0x6e] };

const STOP = 'M64.6 14.23 A46 46 0 0 1 97.09 32.8';
const N = [[40, 84], [40, 36], [80, 84], [80, 73.92]];
const TRAIL = [[76, 64.72, 8, 5.6], [77.3, 58.12, 5.4, 3.2]];
const JET =
  'M80 26.6Q81.5 39.4 95.4 45.2Q83.3 43.6 81.8 46.6Q81.6 50.2 87.4 53.2Q81.5 52.4 80 55.6Q78.5 52.4 72.6 53.2Q78.4 50.2 78.2 46.6Q76.7 43.6 64.6 45.2Q78.5 39.4 80 26.6Z';
const WORD_NO =
  'M0 84L0 22.2L10 32.85L10 84ZM14.6 37.75L31.4 55.64L31.4 70.25L14.6 52.36ZM36 24L46 24L46 85.8L36 75.15ZM62.94 29.57A28.5 30.8 0 0 1 100.97 75.21L94.4 67.32A17.9 21.62 0 0 0 69.18 37.06ZM97.66 78.43A28.5 30.8 0 0 1 59.63 32.79L66.2 40.68A17.9 21.62 0 0 0 91.42 70.94Z';
const WORD_FLY =
  'M114.6 84L114.6 24L124.6 24L124.6 84ZM129.2 24L145.6 24L145.6 33L129.2 33ZM129.2 50.5L141.1 50.5L141.1 59.5L129.2 59.5ZM150.6 84L150.6 18L160.6 28.65L160.6 84ZM165 40L175.62 40L183.56 62.27L178.25 77.15ZM196.38 40L207 40L185.25 101L174.63 101Z';
export const WORD_WIDTH = 207;

function arc(x1, y1, rx, ry, rotDeg, large, sweep, x2, y2, steps) {
  const phi = (rotDeg * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const hx = (x1 - x2) / 2;
  const hy = (y1 - y2) / 2;
  const xp = cos * hx + sin * hy;
  const yp = -sin * hx + cos * hy;
  const grow = (xp * xp) / (rx * rx) + (yp * yp) / (ry * ry);
  if (grow > 1) {
    rx *= Math.sqrt(grow);
    ry *= Math.sqrt(grow);
  }
  const den = rx * rx * yp * yp + ry * ry * xp * xp;
  const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, (rx * rx * ry * ry - den) / den));
  const cxp = (k * rx * yp) / ry;
  const cyp = (-k * ry * xp) / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2;
  const cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const angle = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const t0 = angle(1, 0, (xp - cxp) / rx, (yp - cyp) / ry);
  let dt = angle((xp - cxp) / rx, (yp - cyp) / ry, (-xp - cxp) / rx, (-yp - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  if (sweep && dt < 0) dt += 2 * Math.PI;
  return Array.from({ length: steps }, (_, i) => {
    const t = t0 + (dt * (i + 1)) / steps;
    const ex = rx * Math.cos(t);
    const ey = ry * Math.sin(t);
    return [cos * ex - sin * ey + cx, sin * ex + cos * ey + cy];
  });
}

function flatten(d, steps) {
  const tokens = d.match(/[MLHVQAZ]|-?\d*\.?\d+/g);
  const rings = [];
  let ring = null;
  let cmd = null;
  let x = 0;
  let y = 0;
  let i = 0;
  const num = () => parseFloat(tokens[i++]);
  while (i < tokens.length) {
    if (/[A-Z]/.test(tokens[i])) cmd = tokens[i++];
    if (cmd === 'M') {
      x = num();
      y = num();
      ring = [[x, y]];
      rings.push(ring);
      cmd = 'L';
    } else if (cmd === 'L') {
      x = num();
      y = num();
      ring.push([x, y]);
    } else if (cmd === 'H') {
      x = num();
      ring.push([x, y]);
    } else if (cmd === 'V') {
      y = num();
      ring.push([x, y]);
    } else if (cmd === 'Q') {
      const qx = num();
      const qy = num();
      const ex = num();
      const ey = num();
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const u = 1 - t;
        ring.push([u * u * x + 2 * u * t * qx + t * t * ex, u * u * y + 2 * u * t * qy + t * t * ey]);
      }
      x = ex;
      y = ey;
    } else if (cmd === 'A') {
      const [rx, ry, rot, large, sweep, ex, ey] = Array.from({ length: 7 }, num);
      ring.push(...arc(x, y, rx, ry, rot, large, sweep, ex, ey, steps));
      x = ex;
      y = ey;
    } else if (cmd === 'Z') {
      cmd = null;
    }
  }
  return rings;
}

const inPoly = (x, y, poly) => {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
};

function bounds(pts, pad = 0) {
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return { pts, x0: Math.min(...xs) - pad, x1: Math.max(...xs) + pad, y0: Math.min(...ys) - pad, y1: Math.max(...ys) + pad };
}

const inBox = (x, y, b) => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1;

const inAny = (x, y, shapes) => shapes.some((s) => inBox(x, y, s) && inPoly(x, y, s.pts));

function nearLine(x, y, line, h) {
  if (!inBox(x, y, line)) return false;
  const pts = line.pts;
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1];
    const dx = pts[i][0] - ax;
    const dy = pts[i][1] - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
    if (Math.hypot(x - ax - t * dx, y - ay - t * dy) <= h) return true;
  }
  return false;
}

function mitredStroke(pts, width) {
  const h = width / 2;
  const dirs = [];
  const parts = [];
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1];
    const [bx, by] = pts[i];
    const len = Math.hypot(bx - ax, by - ay);
    const ux = (bx - ax) / len;
    const uy = (by - ay) / len;
    dirs.push([ux, uy]);
    parts.push([[ax - uy * h, ay + ux * h], [bx - uy * h, by + ux * h], [bx + uy * h, by - ux * h], [ax + uy * h, ay - ux * h]]);
  }
  for (let i = 1; i < pts.length - 1; i++) {
    const [vx, vy] = pts[i];
    const [ax, ay] = dirs[i - 1];
    const [bx, by] = dirs[i];
    const n1 = -ay * bx + ax * by > 0 ? [ay, -ax] : [-ay, ax];
    const n2 = -by * ax + bx * ay < 0 ? [by, -bx] : [-by, bx];
    const p = [vx + n1[0] * h, vy + n1[1] * h];
    const q = [vx + n2[0] * h, vy + n2[1] * h];
    const t = ((q[0] - p[0]) * by - (q[1] - p[1]) * bx) / (ax * by - ay * bx);
    parts.push([[vx, vy], p, [p[0] + ax * t, p[1] + ay * t], q]);
  }
  return parts.map((pts) => bounds(pts));
}

const stopLine = flatten(STOP, 48)[0];
const jet = flatten(JET, 16).map((pts) => bounds(pts));
const trail = TRAIL.map(([x, y, w, h]) => bounds([[x, y], [x + w, y], [x + w, y + h], [x, y + h]]));
const wordNo = flatten(WORD_NO, 64).map((pts) => bounds(pts));
const wordFly = flatten(WORD_FLY, 64).map((pts) => bounds(pts));

export function markPainter(tone, { bold = false } = {}) {
  const ring = (bold ? 7 : 4) / 2;
  const bar = (bold ? 12 : 8) / 2;
  const n = mitredStroke(N, bold ? 12 : 10);
  const stop = bounds(stopLine, bar);
  return (x, y) => {
    if (inAny(x, y, n) || inAny(x, y, trail) || inAny(x, y, jet)) return tone.ink;
    if (nearLine(x, y, stop, bar)) return tone.stop;
    if (Math.abs(Math.hypot(x - 60, y - 60) - 46) <= ring) return tone.ink;
    return null;
  };
}

export function wordPainter(tone) {
  return (x, y) => (inAny(x, y, wordNo) ? tone.stop : inAny(x, y, wordFly) ? tone.ink : null);
}

const inTile = (x, y, r) => {
  const dx = Math.max(r - x, x - (120 - r), 0);
  const dy = Math.max(r - y, y - (120 - r), 0);
  return dx * dx + dy * dy <= r * r;
};

export function renderIcon(size, { tone, bg = null, radius = 0, inset = 0, bold = false, ss = 4 }) {
  const paint = markPainter(tone, { bold });
  const k = (120 - inset * 2) / 120;
  const px = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let qx = 0; qx < size; qx++) {
      let r = 0, g = 0, b = 0, hits = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = ((qx + (sx + 0.5) / ss) / size) * 120;
          const y = ((py + (sy + 0.5) / ss) / size) * 120;
          const c = paint((x - inset) / k, (y - inset) / k) ?? (bg && inTile(x, y, radius) ? bg : null);
          if (c) { r += c[0]; g += c[1]; b += c[2]; hits++; }
        }
      }
      const i = (py * size + qx) * 4;
      if (!hits) continue;
      px[i] = Math.round(r / hits);
      px[i + 1] = Math.round(g / hits);
      px[i + 2] = Math.round(b / hits);
      px[i + 3] = Math.round((255 * hits) / (ss * ss));
    }
  }
  return px;
}

export function stamp(px, width, paint, { x, y, scale, w, h, ss = 4 }) {
  const height = px.length / 4 / width;
  for (let py = Math.floor(y); py < Math.ceil(y + h * scale); py++) {
    for (let qx = Math.floor(x); qx < Math.ceil(x + w * scale); qx++) {
      if (qx < 0 || py < 0 || qx >= width || py >= height) continue;
      let r = 0, g = 0, b = 0, hits = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = paint((qx + (sx + 0.5) / ss - x) / scale, (py + (sy + 0.5) / ss - y) / scale);
          if (c) { r += c[0]; g += c[1]; b += c[2]; hits++; }
        }
      }
      if (!hits) continue;
      const a = hits / (ss * ss);
      const i = (py * width + qx) * 4;
      px[i] = Math.round(px[i] * (1 - a) + (r / hits) * a);
      px[i + 1] = Math.round(px[i + 1] * (1 - a) + (g / hits) * a);
      px[i + 2] = Math.round(px[i + 2] * (1 - a) + (b / hits) * a);
    }
  }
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

export function encodePng(width, height, px) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    px.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
