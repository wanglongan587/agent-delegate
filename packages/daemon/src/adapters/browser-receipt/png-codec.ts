import zlib from 'node:zlib';
import type { RgbaImageData } from '../../domain/verification/browser-receipt-policy.js';

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_DIM = 4096;
const MAX_BYTES = 64 * 1024 * 1024;
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

const crc32 = (bytes: Uint8Array) => {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = CRC[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const paeth = (a: number, b: number, c: number) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  return pa <= pb && pa <= Math.abs(p - c) ? a : pb <= Math.abs(p - c) ? b : c;
};

const chunk = (type: string, data: Buffer) => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
};

export function decodePngRgba(buffer: Buffer): RgbaImageData {
  if (buffer.length < 33 || !buffer.subarray(0, 8).equals(PNG_SIG))
    throw new Error('Invalid PNG signature.');
  let off = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  let sawIhdr = false;
  let sawIend = false;
  const idat: Buffer[] = [];
  while (off + 12 <= buffer.length) {
    const len = buffer.readUInt32BE(off);
    const type = buffer.toString('ascii', off + 4, off + 8);
    if (off + 12 + len > buffer.length) throw new Error(`Truncated PNG chunk "${type}".`);
    const data = buffer.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      if (len !== 13) throw new Error('Invalid PNG IHDR length.');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9] ?? 0;
      if (width === 0 || height === 0 || width > MAX_DIM || height > MAX_DIM)
        throw new Error(`Unsupported PNG dimensions ${width}x${height}.`);
      if (data[8] !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0)
        throw new Error('Only 8-bit non-interlaced PNG images are supported.');
      if (colorType !== 2 && colorType !== 6)
        throw new Error(`Unsupported PNG colorType ${colorType} (expected RGB or RGBA).`);
      sawIhdr = true;
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    off += 12 + len;
  }
  if (!sawIhdr || !sawIend || idat.length === 0) throw new Error('Incomplete PNG stream.');
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const expected = (stride + 1) * height;
  if (expected > MAX_BYTES) throw new Error('PNG decompressed payload exceeds limit.');
  const inflated = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
  if (inflated.length !== expected) throw new Error('PNG IDAT length mismatch.');
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const f = inflated[rowStart] ?? 0;
    for (let x = 0; x < stride; x += 1) {
      const raw = inflated[rowStart + 1 + x] ?? 0;
      const a = x >= bpp ? cur[x - bpp]! : 0;
      const b = prev[x]!;
      const c = x >= bpp ? prev[x - bpp]! : 0;
      if (f > 4) throw new Error(`Unsupported PNG filter type ${f}.`);
      cur[x] =
        (raw +
          (f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paeth(a, b, c))) &
        0xff;
    }
    for (let px = 0; px < width; px += 1) {
      const dst = (y * width + px) * 4;
      const src = px * bpp;
      rgba[dst] = cur[src]!;
      rgba[dst + 1] = cur[src + 1]!;
      rgba[dst + 2] = cur[src + 2]!;
      rgba[dst + 3] = bpp === 4 ? cur[src + 3]! : 255;
    }
    prev.set(cur);
  }
  return { width, height, data: rgba };
}

export function encodePngRgba(image: RgbaImageData): Buffer {
  const { width, height, data } = image;
  const stride = width * 4;
  if (data.length !== stride * height)
    throw new Error('RGBA buffer length does not match image dimensions.');
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1)
    raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  return Buffer.concat([
    PNG_SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
