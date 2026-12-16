// Renders the app icons (PNG) with 4×4 supersampling. Run: node web/scripts/make-icons.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), "../public/icons");
fs.mkdirSync(out, { recursive: true });

const TOP = [47, 111, 237];
const BOTTOM = [27, 79, 196];

// Feed glyph in unit space (y down): a dot and two quarter rings around it.
function glyph(x, y) {
  const cx = 0.22, cy = 0.78;
  const dx = x - cx, dy = y - cy, d = Math.hypot(dx, dy);
  if (d <= 0.1) return true;
  if (dx < 0 || dy > 0) return false;
  return (d >= 0.32 && d <= 0.45) || (d >= 0.58 && d <= 0.71);
}

function inRoundRect(x, y, r) {
  const qx = Math.max(r - x, 0, x - (1 - r));
  const qy = Math.max(r - y, 0, y - (1 - r));
  return Math.hypot(qx, qy) <= r;
}

function render(size, { maskable = false, inset = 0.22 } = {}) {
  const png = new PNG({ width: size, height: size });
  const S = 4;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let bg = 0, fg = 0;
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const x = (px + (sx + 0.5) / S) / size;
          const y = (py + (sy + 0.5) / S) / size;
          if (!maskable && !inRoundRect(x, y, 0.22)) continue;
          bg++;
          const gx = (x - inset) / (1 - 2 * inset), gy = (y - inset) / (1 - 2 * inset);
          if (gx >= 0 && gx <= 1 && gy >= 0 && gy <= 1 && glyph(gx, gy)) fg++;
        }
      }
      const t = py / size;
      const base = TOP.map((c, i) => Math.round(c + (BOTTOM[i] - c) * t));
      const a = bg / (S * S), f = bg ? fg / bg : 0;
      const i = (py * size + px) * 4;
      png.data[i] = Math.round(base[0] + (255 - base[0]) * f);
      png.data[i + 1] = Math.round(base[1] + (255 - base[1]) * f);
      png.data[i + 2] = Math.round(base[2] + (255 - base[2]) * f);
      png.data[i + 3] = Math.round(255 * a);
    }
  }
  return PNG.sync.write(png);
}

fs.writeFileSync(path.join(out, "icon-192.png"), render(192));
fs.writeFileSync(path.join(out, "icon-512.png"), render(512));
fs.writeFileSync(path.join(out, "maskable-512.png"), render(512, { maskable: true, inset: 0.27 }));
fs.writeFileSync(path.join(out, "apple-touch-icon.png"), render(180, { maskable: true, inset: 0.22 }));
fs.writeFileSync(path.join(out, "badge-96.png"), render(96));
console.log("icons written to", out);
