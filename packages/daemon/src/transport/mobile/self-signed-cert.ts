// M5 ⑦（07 §9 / §12.4）：本地 HTTPS 用的自签证书生成器。
// **零原生依赖**：只用 node:crypto（RSA-2048 + SHA-256），手工 DER 编码一个 X.509 v3 证书。
// 证书是 TOFU（首次使用时信任）：指纹在启动时打印，由用户在手机上核对。
import crypto from 'node:crypto';

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let rest = len;
  while (rest > 0) {
    bytes.unshift(rest & 0xff);
    rest >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

const seq = (...items: Buffer[]): Buffer => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]): Buffer => tlv(0x31, Buffer.concat(items));
const octetString = (buf: Buffer): Buffer => tlv(0x04, buf);
const bitString = (buf: Buffer): Buffer => tlv(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
const boolean = (value: boolean): Buffer => tlv(0x01, Buffer.from([value ? 0xff : 0x00]));
const utf8String = (value: string): Buffer => tlv(0x0c, Buffer.from(value, 'utf8'));
const ia5String = (value: string): Buffer => tlv(0x16, Buffer.from(value, 'ascii'));

function integer(value: Buffer | number): Buffer {
  if (typeof value === 'number') {
    let v = value;
    const bytes: number[] = [];
    do {
      bytes.unshift(v & 0xff);
      v >>>= 8;
    } while (v > 0);
    if ((bytes[0] ?? 0) & 0x80) bytes.unshift(0x00);
    return tlv(0x02, Buffer.from(bytes));
  }
  const trimmed = value.length > 1 && value[0] === 0x00 && (value[1]! & 0x80) === 0 ? value.subarray(1) : value;
  const needsPad = (trimmed[0] ?? 0) & 0x80;
  return tlv(0x02, needsPad ? Buffer.concat([Buffer.from([0x00]), trimmed]) : trimmed);
}

function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map((p) => Number.parseInt(p, 10));
  const bytes: number[] = [parts[0]! * 40 + parts[1]!];
  for (const part of parts.slice(2)) {
    const chunk: number[] = [];
    let v = part;
    do {
      chunk.unshift(v & 0x7f);
      v >>>= 7;
    } while (v > 0);
    for (let i = 0; i < chunk.length - 1; i += 1) chunk[i]! |= 0x80;
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function utcTime(date: Date): Buffer {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const value =
    `${pad(date.getUTCFullYear() % 100)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return tlv(0x17, Buffer.from(value, 'ascii'));
}

function name(commonName: string): Buffer {
  return seq(set(seq(oid('2.5.4.3'), utf8String(commonName))));
}

function ipv4ToBytes(ip: string): Buffer | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const bytes = parts.map((p) => Number.parseInt(p, 10));
  if (bytes.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) return null;
  return Buffer.from(bytes);
}

export interface SelfSignedCert {
  readonly certPem: string;
  readonly keyPem: string;
  readonly fingerprintSha256: string;
  readonly notAfter: string;
}

/**
 * 生成一张自签 X.509 v3 证书（basicConstraints CA:TRUE + keyUsage + SAN）。
 * SAN 覆盖传入的 IP / DNS 名；不传则只含 localhost 与 127.0.0.1。
 */
export function generateSelfSignedCert(options: {
  readonly commonName?: string;
  readonly dnsNames?: readonly string[];
  readonly ipAddresses?: readonly string[];
  readonly validDays?: number;
  readonly now?: Date;
} = {}): SelfSignedCert {
  const now = options.now ?? new Date();
  const notAfter = new Date(now.getTime() + (options.validDays ?? 365) * 24 * 60 * 60 * 1000);
  const commonName = options.commonName ?? 'agent-delegate-mobile';

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;

  const dnsNames = new Set(['localhost', ...(options.dnsNames ?? [])]);
  const ipAddresses = new Set(['127.0.0.1', ...(options.ipAddresses ?? [])]);

  const generalNames: Buffer[] = [];
  for (const dns of dnsNames) {
    generalNames.push(tlv(0x82, Buffer.from(dns, 'ascii'))); // [2] dNSName
  }
  for (const ip of ipAddresses) {
    const bytes = ipv4ToBytes(ip);
    if (bytes !== null) {
      generalNames.push(tlv(0x87, bytes)); // [7] iPAddress
    }
  }

  const extensions = seq(
    seq(
      oid('2.5.29.19'), // basicConstraints
      boolean(true),
      octetString(seq(boolean(true))),
    ),
    seq(
      oid('2.5.29.15'), // keyUsage
      boolean(true),
      // digitalSignature(0) | keyEncipherment(2) | keyCertSign(5)
      octetString(tlv(0x03, Buffer.from([0x01, 0xa4]))),
    ),
    seq(
      oid('2.5.29.37'), // extKeyUsage
      boolean(false),
      octetString(seq(oid('1.3.6.1.5.5.7.3.1'))), // serverAuth
    ),
    seq(oid('2.5.29.17'), boolean(false), octetString(seq(...generalNames))), // subjectAltName
  );

  const signatureAlgorithm = seq(oid('1.2.840.113549.1.1.11'), tlv(0x05, Buffer.alloc(0)));
  const serial = crypto.randomBytes(16);
  serial[0]! &= 0x7f;

  const tbs = seq(
    tlv(0xa0, integer(2)), // [0] EXPLICIT version v3
    integer(serial),
    signatureAlgorithm,
    name(commonName),
    seq(utcTime(now), utcTime(notAfter)),
    name(commonName),
    spkiDer,
    tlv(0xa3, extensions), // [3] EXPLICIT extensions
  );

  const signature = crypto.sign('sha256', tbs, privateKey);
  const cert = seq(tbs, signatureAlgorithm, bitString(signature));
  const certPem = `-----BEGIN CERTIFICATE-----\n${cert
    .toString('base64')
    .match(/.{1,64}/g)!
    .join('\n')}\n-----END CERTIFICATE-----\n`;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  const fingerprintSha256 = crypto
    .createHash('sha256')
    .update(cert)
    .digest('hex')
    .replace(/(.{2})(?!$)/g, '$1:')
    .toUpperCase();

  return {
    certPem,
    keyPem,
    fingerprintSha256,
    notAfter: notAfter.toISOString(),
  };
}
