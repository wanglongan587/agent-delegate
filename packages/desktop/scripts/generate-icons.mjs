#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ICONS_DIR = path.resolve(SCRIPT_DIR, '../src-tauri/icons');

/** Resting "Delegate Seal" palette — all values are Presence v6 tokens. */
export const BRAND_COLORS = Object.freeze({
  ink: [0x1b, 0x20, 0x29], // Presence v6 light --text-primary
  paper: [0xf9, 0xfa, 0xfb], // Presence v6 light --bg-canvas
  rim: [0x68, 0x71, 0x7f], // Presence v6 light --text-muted (achromatic dark-shell keyline)
});

/** Full Windows shell ladder: micro <=24, canonical two-piece >=32. */
export const ICON_SIZES = Object.freeze([16, 20, 24, 32, 40, 48, 64, 128, 256]);
export const TRAY_SIZE = 32;

const MICRO_MAX_SIZE = 24;
const GRID = 32;
const AA_FEATHER_PX = 0.8;

/**
 * Canonical two-piece arrow-A from the sidebar. Coordinates are the production
 * 32-grid path translated into the inset tile (+2) and scaled by the 87.5% tile
 * ratio (0.875): x' = 2 + x * 0.875, y' = 2 + y * 0.875.
 */
const MAIN_POLYGONS = Object.freeze([
  Object.freeze([
    Object.freeze([6.375, 22.125]),
    Object.freeze([14.25, 9.0]),
    Object.freeze([17.75, 9.0]),
    Object.freeze([9.875, 22.125]),
  ]),
  Object.freeze([
    Object.freeze([12.5, 22.125]),
    Object.freeze([19.0625, 11.1875]),
    Object.freeze([25.625, 22.125]),
    Object.freeze([21.25, 22.125]),
    Object.freeze([19.0625, 18.1875]),
    Object.freeze([16.875, 22.125]),
  ]),
]);

/**
 * Optical micro master (16/20/24/tray): one connected chevron-A with a clear
 * bottom notch. No hairline seam and no interior slit survive at those sizes.
 */
const MICRO_POLYGON = Object.freeze([
  Object.freeze([5.2, 23.2]),
  Object.freeze([14.9, 7.6]),
  Object.freeze([17.1, 7.6]),
  Object.freeze([26.8, 23.2]),
  Object.freeze([21.6, 23.2]),
  Object.freeze([16.0, 15.6]),
  Object.freeze([10.4, 23.2]),
]);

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

export function encodeRgbaPng(width, height, rgba) {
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

function signedDistRoundedBox(px, py, cx, cy, halfW, halfH, radius) {
  const qx = Math.abs(px - cx) - (halfW - radius);
  const qy = Math.abs(py - cy) - (halfH - radius);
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

function pointInPolygon(px, py, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    const intersects =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function signedDistPolygon(px, py, polygon) {
  let minDist = Infinity;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const [ax, ay] = polygon[j];
    const [bx, by] = polygon[i];
    const d = signedDistSegment(px, py, ax, ay, bx, by);
    if (d < minDist) minDist = d;
  }
  return pointInPolygon(px, py, polygon) ? -minDist : minDist;
}

function signedDistPolygons(px, py, polygons) {
  let minDist = Infinity;
  for (const polygon of polygons) {
    const d = signedDistPolygon(px, py, polygon);
    if (d < minDist) minDist = d;
  }
  return minDist;
}

/** Standard straight-alpha "source over" compositing of one opaque flat color. */
function paintOver(dst, color, coverage) {
  if (coverage <= 0) return;
  const sa = coverage;
  const da = dst[3];
  const outA = sa + da * (1 - sa);
  if (outA <= 0) {
    dst[0] = 0;
    dst[1] = 0;
    dst[2] = 0;
    dst[3] = 0;
    return;
  }
  for (let c = 0; c < 3; c += 1) {
    dst[c] = (color[c] * sa + dst[c] * da * (1 - sa)) / outA;
  }
  dst[3] = outA;
}

/**
 * Renders one icon size analytically (no raster downscaling) with straight RGBA.
 * `micro: true` forces the solid chevron optical master (used by the 32px tray
 * bitmap, which Windows/WebView display around 16–24 logical px).
 */
export function renderIconRgba(size, options = {}) {
  const micro =
    options.micro === true || (options.micro !== false && size <= MICRO_MAX_SIZE);
  const buf = Buffer.alloc(size * size * 4);
  const pxPerUnit = size / GRID;
  const rimPx = options.rimPx ?? Math.max(1, Math.round(size * 0.0078));
  const rimUnits = rimPx / pxPerUnit;

  const tile = micro
    ? { cx: 16, cy: 16, halfW: 16, halfH: 16, radius: 8 }
    : { cx: 16, cy: 16, halfW: 14, halfH: 14, radius: 7 };
  const innerTile = {
    cx: tile.cx,
    cy: tile.cy,
    halfW: Math.max(0.5, tile.halfW - rimUnits),
    halfH: Math.max(0.5, tile.halfH - rimUnits),
    radius: Math.max(0.5, tile.radius - rimUnits),
  };
  const polygons = micro ? [MICRO_POLYGON] : MAIN_POLYGONS;

  for (let y = 0; y < size; y += 1) {
    const py = ((y + 0.5) / size) * GRID;
    for (let x = 0; x < size; x += 1) {
      const px = ((x + 0.5) / size) * GRID;

      const dTile = signedDistRoundedBox(
        px,
        py,
        tile.cx,
        tile.cy,
        tile.halfW,
        tile.halfH,
        tile.radius,
      );
      const tileCoverage = clamp01(0.5 - (dTile * pxPerUnit) / AA_FEATHER_PX);
      if (tileCoverage <= 0) continue;

      const dInner = signedDistRoundedBox(
        px,
        py,
        innerTile.cx,
        innerTile.cy,
        innerTile.halfW,
        innerTile.halfH,
        innerTile.radius,
      );
      const dRim = Math.max(dTile, -dInner);
      const rimCoverage = clamp01(0.5 - (dRim * pxPerUnit) / AA_FEATHER_PX);

      const dGlyph = signedDistPolygons(px, py, polygons);
      const glyphCoverage = clamp01(0.5 - (dGlyph * pxPerUnit) / AA_FEATHER_PX);

      const rgba = [0, 0, 0, 0];
      paintOver(rgba, BRAND_COLORS.ink, tileCoverage);
      paintOver(rgba, BRAND_COLORS.rim, rimCoverage);
      paintOver(rgba, BRAND_COLORS.paper, glyphCoverage);

      const offset = (y * size + x) * 4;
      buf[offset] = Math.round(rgba[0]);
      buf[offset + 1] = Math.round(rgba[1]);
      buf[offset + 2] = Math.round(rgba[2]);
      buf[offset + 3] = Math.round(rgba[3] * 255);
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

  const rendered = new Map();
  for (const size of ICON_SIZES) {
    rendered.set(size, renderIconRgba(size));
  }

  const png32 = encodeRgbaPng(32, 32, rendered.get(32));
  const png128 = encodeRgbaPng(128, 128, rendered.get(128));
  const png256 = encodeRgbaPng(256, 256, rendered.get(256));

  const icoBuf = encodeIco(
    ICON_SIZES.map((size) => ({
      size,
      data: size === 256 ? png256 : encodeBmpIcoEntry(size, rendered.get(size)),
    })),
  );

  // The 32px tray master is shown around 16–24 logical px, so keep a 2px rim
  // (≈1px after shell downscaling) and the solid micro glyph.
  const trayRgba = renderIconRgba(TRAY_SIZE, { micro: true, rimPx: 2 });
  const trayPng = encodeRgbaPng(TRAY_SIZE, TRAY_SIZE, trayRgba);

  fs.writeFileSync(path.join(targetDir, '32x32.png'), png32);
  fs.writeFileSync(path.join(targetDir, '128x128.png'), png128);
  fs.writeFileSync(path.join(targetDir, 'icon.png'), png256);
  fs.writeFileSync(path.join(targetDir, 'icon.ico'), icoBuf);
  fs.writeFileSync(path.join(targetDir, 'tray.png'), trayPng);
  fs.writeFileSync(path.join(targetDir, 'tray.rgba'), trayRgba);

  return {
    targetDir,
    files: ['32x32.png', '128x128.png', 'icon.png', 'icon.ico', 'tray.png', 'tray.rgba'],
    icoSizes: [...ICON_SIZES],
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const result = generateIcons();
  process.stdout.write(`Generated icons in ${result.targetDir}: ${result.files.join(', ')}\n`);
}
