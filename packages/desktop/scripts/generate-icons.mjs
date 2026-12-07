#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ICONS_DIR = path.resolve(SCRIPT_DIR, '../src-tauri/icons');

// CRC-32 lookup table for PNG chunks
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowOut = y * (stride + 1);
    raw[rowOut] = 0; // filter type 0
    rgba.copy(raw, rowOut + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function signedDistRoundedBox(px, py, halfW, halfH, radius) {
  const qx = Math.abs(px) - (halfW - radius);
  const qy = Math.abs(py) - (halfH - radius);
  const outX = Math.max(qx, 0);
  const outY = Math.max(qy, 0);
  return Math.hypot(outX, outY) + Math.min(Math.max(qx, qy), 0) - radius;
}

function signedDistSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay;
  const h = denom === 0 ? 0 : clamp01((pax * bax + pay * bay) / denom);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

/**
 * Renders a crisp Studio Cobalt (#2563EB) rounded-square badge with an inner
 * subtle architectural border and clean geometric white "AD" monogram.
 * Normalized coordinates in [-1, 1] x [-1, 1].
 */
function renderIconRgba(size) {
  const buf = Buffer.alloc(size * size * 4);
  const aa = 1.5 / size; // ~0.75px antialiasing feather

  // Colors: Cobalt Studio (#2563EB) with subtle highlight top-left (#3B82F6)
  for (let y = 0; y < size; y += 1) {
    const ny = ((y + 0.5) / size) * 2 - 1;
    for (let x = 0; x < size; x += 1) {
      const nx = ((x + 0.5) / size) * 2 - 1;

      const boxDist = signedDistRoundedBox(nx, ny, 0.88, 0.88, 0.28);
      const outerAlpha = clamp01(0.5 - boxDist / aa);
      if (outerAlpha <= 0) {
        continue;
      }

      // Base Cobalt fill with very slight directional studio depth (no flashy gradient)
      const shade = clamp01((0.5 - (nx * 0.15 + ny * 0.25)) * 0.2);
      let r = Math.round(37 + shade * 18); // ~#2563EB
      let g = Math.round(99 + shade * 20);
      let b = Math.round(235 + shade * 10);

      // Subtle inner hairline frame
      const frameDist = Math.abs(signedDistRoundedBox(nx, ny, 0.82, 0.82, 0.23)) - 0.015;
      const frameMix = clamp01(0.5 - frameDist / aa) * 0.22;
      r = Math.round(r * (1 - frameMix) + 255 * frameMix);
      g = Math.round(g * (1 - frameMix) + 255 * frameMix);
      b = Math.round(b * (1 - frameMix) + 255 * frameMix);

      // Geometric "A" on left (-0.54 .. -0.06), "D" on right (0.08 .. 0.56)
      const strokeRadius = 0.068;
      const dALeft = signedDistSegment(nx, ny, -0.52, 0.36, -0.30, -0.36);
      const dARight = signedDistSegment(nx, ny, -0.30, -0.36, -0.08, 0.36);
      const dABar = signedDistSegment(nx, ny, -0.44, 0.10, -0.16, 0.10);

      const dDVBar = signedDistSegment(nx, ny, 0.12, -0.36, 0.12, 0.36);
      const dDTop = signedDistSegment(nx, ny, 0.12, -0.36, 0.30, -0.36);
      const dDBot = signedDistSegment(nx, ny, 0.12, 0.36, 0.30, 0.36);
      // Right arc of D centered at (0.30, 0) with radius 0.36 for x >= 0.30
      let dDArc;
      if (nx >= 0.30) {
        dDArc = Math.abs(Math.hypot(nx - 0.30, ny) - 0.36);
      } else {
        dDArc = Math.min(
          Math.hypot(nx - 0.30, ny + 0.36),
          Math.hypot(nx - 0.30, ny - 0.36),
        );
      }

      const minGlyphDist =
        Math.min(dALeft, dARight, dABar, dDVBar, dDTop, dDBot, dDArc) - strokeRadius;
      const glyphMix = clamp01(0.5 - minGlyphDist / aa);

      r = Math.round(r * (1 - glyphMix) + 255 * glyphMix);
      g = Math.round(g * (1 - glyphMix) + 255 * glyphMix);
      b = Math.round(b * (1 - glyphMix) + 255 * glyphMix);

      const offset = (y * size + x) * 4;
      buf[offset] = r;
      buf[offset + 1] = g;
      buf[offset + 2] = b;
      buf[offset + 3] = Math.round(outerAlpha * 255);
    }
  }
  return buf;
}

/**
 * Encodes a 32-bit BGRA DIB entry for ICO (universally supported by rc.exe / tauri-build).
 */
function encodeBmpIcoEntry(size, rgba) {
  const headerSize = 40;
  const pixelBytes = size * size * 4;
  const maskRowBytes = Math.ceil(size / 32) * 4;
  const maskBytes = maskRowBytes * size;
  const out = Buffer.alloc(headerSize + pixelBytes + maskBytes);

  out.writeUInt32LE(headerSize, 0); // biSize
  out.writeInt32LE(size, 4); // biWidth
  out.writeInt32LE(size * 2, 8); // biHeight (color + AND mask)
  out.writeUInt16LE(1, 12); // biPlanes
  out.writeUInt16LE(32, 14); // biBitCount
  out.writeUInt32LE(0, 16); // biCompression (BI_RGB)
  out.writeUInt32LE(pixelBytes + maskBytes, 20); // biSizeImage

  // DIB rows are bottom-to-top in BGRA order
  for (let y = 0; y < size; y += 1) {
    const srcY = size - 1 - y;
    for (let x = 0; x < size; x += 1) {
      const srcOff = (srcY * size + x) * 4;
      const dstOff = headerSize + (y * size + x) * 4;
      out[dstOff] = rgba[srcOff + 2]; // B
      out[dstOff + 1] = rgba[srcOff + 1]; // G
      out[dstOff + 2] = rgba[srcOff]; // R
      out[dstOff + 3] = rgba[srcOff + 3]; // A
    }
  }

  // Leave AND mask zeroed (32-bit alpha channel controls transparency)
  return out;
}

function encodeIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = ICON
  header.writeUInt16LE(entries.length, 4);

  const dirEntries = [];
  let offset = 6 + entries.length * 16;
  for (const entry of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = entry.size >= 256 ? 0 : entry.size;
    dir[1] = entry.size >= 256 ? 0 : entry.size;
    dir[2] = 0; // palette count
    dir[3] = 0; // reserved
    dir.writeUInt16LE(1, 4); // color planes
    dir.writeUInt16LE(32, 6); // bits per pixel
    dir.writeUInt32LE(entry.data.length, 8);
    dir.writeUInt32LE(offset, 12);
    dirEntries.push(dir);
    offset += entry.data.length;
  }

  return Buffer.concat([header, ...dirEntries, ...entries.map((e) => e.data)]);
}

export function generateIcons(targetDir = ICONS_DIR) {
  fs.mkdirSync(targetDir, { recursive: true });

  const rgba32 = renderIconRgba(32);
  const rgba48 = renderIconRgba(48);
  const rgba128 = renderIconRgba(128);
  const rgba256 = renderIconRgba(256);

  const png32 = encodeRgbaPng(32, 32, rgba32);
  const png128 = encodeRgbaPng(128, 128, rgba128);
  const png256 = encodeRgbaPng(256, 256, rgba256);

  const icoBuf = encodeIco([
    { size: 32, data: encodeBmpIcoEntry(32, rgba32) },
    { size: 48, data: encodeBmpIcoEntry(48, rgba48) },
    { size: 256, data: png256 },
  ]);

  fs.writeFileSync(path.join(targetDir, '32x32.png'), png32);
  fs.writeFileSync(path.join(targetDir, '128x128.png'), png128);
  fs.writeFileSync(path.join(targetDir, 'icon.png'), png256);
  fs.writeFileSync(path.join(targetDir, 'icon.ico'), icoBuf);

  return {
    targetDir,
    files: ['32x32.png', '128x128.png', 'icon.png', 'icon.ico'],
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = generateIcons();
  process.stdout.write(`Generated icons in ${result.targetDir}: ${result.files.join(', ')}\n`);
}
