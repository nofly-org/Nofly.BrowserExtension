import { writeFileSync, mkdirSync } from 'node:fs';
import { CONSOLE, NAVY, encodePng, renderIcon } from './brand-mark.mjs';

const dir = new URL('../icons/', import.meta.url);
mkdirSync(dir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const px = renderIcon(size, { tone: CONSOLE, bg: NAVY, radius: 26, inset: 6, bold: size <= 48 });
  writeFileSync(new URL(`icon${size}.png`, dir), encodePng(size, size, px));
  console.log(`  ✓ icons/icon${size}.png`);
}
