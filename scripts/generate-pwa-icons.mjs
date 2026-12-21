#!/usr/bin/env node
/**
 * Deterministic zero-dependency PNG generator for FINOPS PWA icons.
 * Uses 4x supersampled anti-aliasing and pure Node zlib PNG encoding.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  const crc = crc32(Buffer.concat([typeBuf, data]));
  crcBuf.writeUInt32BE(crc, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", compressed),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function insideRoundedRect(x, y, rx0, ry0, rw, rh, radius) {
  const cx = Math.max(rx0 + radius, Math.min(x, rx0 + rw - radius));
  const cy = Math.max(ry0 + radius, Math.min(y, ry0 + rh - radius));
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function insideFinopsMonogram(nx, ny) {
  // Normalized coordinates inside the badge [0, 1] x [0, 1]
  // Vertical stem of 'F'
  if (nx >= 0.28 && nx <= 0.44 && ny >= 0.21 && ny <= 0.81) return true;
  // Top bar of 'F'
  if (nx >= 0.28 && nx <= 0.74 && ny >= 0.21 && ny <= 0.36) return true;
  // Middle bar of 'F'
  if (nx >= 0.28 && nx <= 0.66 && ny >= 0.46 && ny <= 0.60) return true;
  // Precision accent dot bottom-right
  const ddx = nx - 0.68;
  const ddy = ny - 0.74;
  if (ddx * ddx + ddy * ddy <= 0.068 * 0.068) return true;
  return false;
}

function sampleColor(u, v, { maskable }) {
  // Full-bleed dark slate background for maskable & apple-touch; rounded outer shell for standard icons
  const bgTop = [15, 23, 42]; // #0f172a
  const bgBottom = [2, 6, 23]; // #020617
  const tBg = Math.max(0, Math.min(1, (u + v) * 0.5));
  const bgR = bgTop[0] + (bgBottom[0] - bgTop[0]) * tBg;
  const bgG = bgTop[1] + (bgBottom[1] - bgTop[1]) * tBg;
  const bgB = bgTop[2] + (bgBottom[2] - bgTop[2]) * tBg;

  if (!maskable && !insideRoundedRect(u, v, 0, 0, 1, 1, 0.21)) {
    return [0, 0, 0, 0];
  }

  // Maskable keeps core emblem strictly inside the central 64% (18% margin on every side -> safe for Android circles/squircles)
  const margin = maskable ? 0.19 : 0.14;
  const badgeSize = 1 - margin * 2;
  const badgeRadius = badgeSize * 0.22;

  if (insideRoundedRect(u, v, margin, margin, badgeSize, badgeSize, badgeRadius)) {
    const nx = (u - margin) / badgeSize;
    const ny = (v - margin) / badgeSize;

    if (insideFinopsMonogram(nx, ny)) {
      return [2, 6, 23, 255]; // #020617 crisp monogram
    }

    // Cyan-to-teal FINOPS badge gradient (#22d3ee -> #0891b2)
    const t = Math.max(0, Math.min(1, (nx + ny) * 0.5));
    const r = 34 + (8 - 34) * t;
    const g = 211 + (145 - 211) * t;
    const b = 238 + (178 - 238) * t;
    return [r, g, b, 255];
  }

  return [bgR, bgG, bgB, 255];
}

function renderIcon(size, { maskable }) {
  const rgba = Buffer.alloc(size * size * 4);
  const ss = 4; // 4x4 supersampling for smooth anti-aliased edges
  const invTotal = 1 / (ss * ss);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const u = (x + (sx + 0.5) / ss) / size;
          const v = (y + (sy + 0.5) / ss) / size;
          const [sr, sg, sb, sa] = sampleColor(u, v, { maskable });
          r += sr * (sa / 255);
          g += sg * (sa / 255);
          b += sb * (sa / 255);
          a += sa;
        }
      }
      const alpha = a * invTotal;
      const idx = (y * size + x) * 4;
      if (alpha > 0.001) {
        const norm = 255 / alpha;
        rgba[idx] = Math.min(255, Math.round(r * invTotal * norm));
        rgba[idx + 1] = Math.min(255, Math.round(g * invTotal * norm));
        rgba[idx + 2] = Math.min(255, Math.round(b * invTotal * norm));
        rgba[idx + 3] = Math.min(255, Math.round(alpha));
      } else {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
      }
    }
  }
  return encodePng(size, size, rgba);
}

const outDir = path.resolve(process.cwd(), "public", "icons");
fs.mkdirSync(outDir, { recursive: true });

const specs = [
  { name: "favicon-32x32.png", size: 32, maskable: false },
  { name: "apple-touch-icon.png", size: 180, maskable: true },
  { name: "icon-192x192.png", size: 192, maskable: false },
  { name: "icon-512x512.png", size: 512, maskable: false },
  { name: "icon-maskable-192x192.png", size: 192, maskable: true },
  { name: "icon-maskable-512x512.png", size: 512, maskable: true },
];

for (const spec of specs) {
  const png = renderIcon(spec.size, { maskable: spec.maskable });
  const target = path.join(outDir, spec.name);
  fs.writeFileSync(target, png);
  console.log(`Generated ${target} (${spec.size}x${spec.size}, ${png.length} bytes)`);
}
