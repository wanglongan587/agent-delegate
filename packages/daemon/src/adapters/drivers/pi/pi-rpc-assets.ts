import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** SHA-256 of the exact bytes of `approval-hook.mjs` / `selftest-extension.mjs` (LF endings). */
export const PI_APPROVAL_HOOK_SHA256 =
  '77b084bc8534cb9bcebd7dd75a4e5f0725fc3dd50626eb620f21987a335d1752';
export const PI_SELFTEST_EXTENSION_SHA256 =
  'cb0c54c705b66654082a8d6eab44ebfe8045165029a5b37d286af201e6a6f504';

type PiAssetName = 'approval-hook.mjs' | 'selftest-extension.mjs';

export class PiAssetIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PiAssetIntegrityError';
  }
}

export function sha256Hex(data: Uint8Array | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function resolvePiAssetPath(name: PiAssetName): string {
  return fileURLToPath(new URL(`./${name}`, import.meta.url));
}

const PI_ASSET_EXPECTED_SHA256: Readonly<Record<PiAssetName, string>> = {
  'approval-hook.mjs': PI_APPROVAL_HOOK_SHA256,
  'selftest-extension.mjs': PI_SELFTEST_EXTENSION_SHA256,
};

/**
 * Verifies the source bytes against the pinned hash, writes them atomically into a PRIVATE
 * directory (0700, file 0600) and re-reads the copy to verify again. The returned path is what is
 * handed to Pi's `-e`. Production and self-test use exactly the same bytes.
 */
export function materializeVerifiedAsset(opts: {
  readonly name: PiAssetName;
  readonly privateDir: string;
  readonly expectedSha256?: string;
  readonly sourcePath?: string;
}): string {
  const expected = opts.expectedSha256 ?? PI_ASSET_EXPECTED_SHA256[opts.name];
  const source = opts.sourcePath ?? resolvePiAssetPath(opts.name);
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(source);
  } catch (err) {
    throw new PiAssetIntegrityError(
      `Pi asset ${opts.name} is unreadable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (sha256Hex(bytes) !== expected) {
    throw new PiAssetIntegrityError(
      `Pi asset ${opts.name} failed SHA-256 verification (source tampered or stale).`,
    );
  }
  fs.mkdirSync(opts.privateDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(opts.privateDir, 0o700);
  } catch {
    // Not supported on every platform.
  }
  const finalPath = path.join(opts.privateDir, opts.name);
  const tmpPath = `${finalPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, bytes, { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmpPath, finalPath);
  if (sha256Hex(fs.readFileSync(finalPath)) !== expected) {
    throw new PiAssetIntegrityError(
      `Pi asset copy ${finalPath} failed post-write SHA-256 verification.`,
    );
  }
  return finalPath;
}
