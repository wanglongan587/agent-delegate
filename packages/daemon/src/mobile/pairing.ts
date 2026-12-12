// M5 ⑦（07 §9 / §12.4）：一次性配对码 + 短时效 token（安全评审见
// docs/design/2026-experience-redesign/M5-MOBILE-SECURITY-REVIEW.md）。
// 全部状态只在内存：daemon 重启即全部失效（最省事的全局吊销）。
import crypto from 'node:crypto';

/** Crockford base32（32 字符集，去掉易混的 I/L/O/U）→ 8 位 ≈ 2^40 熵。 */
export const PAIRING_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const PAIRING_CODE_LENGTH = 8;
export const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_PAIR_ATTEMPTS = 5;
export const DEFAULT_TOKEN_TTL_MS = 30 * 60 * 1000;
export const TOKEN_BYTES = 32;

export function generatePairingCode(): string {
  let code = '';
  for (let i = 0; i < PAIRING_CODE_LENGTH; i += 1) {
    code += PAIRING_CODE_ALPHABET[crypto.randomInt(0, PAIRING_CODE_ALPHABET.length)];
  }
  return code;
}

/** 常量时间比较（两侧都先做 SHA-256，长度差异不会泄漏）。 */
export function constantTimeEquals(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

export type PairFailureReason = 'invalid' | 'expired' | 'exhausted';

export interface PairingCodeState {
  readonly code: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  failedAttempts: number;
  consumed: boolean;
  invalidated: boolean;
}

export class PairingCodeStore {
  private current: PairingCodeState | null = null;

  constructor(
    private readonly options: {
      readonly ttlMs?: number;
      readonly maxAttempts?: number;
      readonly now?: () => number;
      readonly codeGenerator?: () => string;
    } = {},
  ) {}

  private nowMs(): number {
    return this.options.now?.() ?? Date.now();
  }

  issue(): { code: string; expiresAtMs: number } {
    const code = (this.options.codeGenerator ?? generatePairingCode)();
    const issuedAtMs = this.nowMs();
    this.current = {
      code,
      issuedAtMs,
      expiresAtMs: issuedAtMs + (this.options.ttlMs ?? DEFAULT_PAIRING_TTL_MS),
      failedAttempts: 0,
      consumed: false,
      invalidated: false,
    };
    return { code, expiresAtMs: this.current.expiresAtMs };
  }

  /** 成功配对即作废（一次性）。 */
  consume(candidate: string): { ok: true } | { ok: false; reason: PairFailureReason } {
    const state = this.current;
    const nowMs = this.nowMs();
    if (state === null || state.consumed || state.invalidated) {
      return { ok: false, reason: 'invalid' };
    }
    if (nowMs > state.expiresAtMs) {
      state.invalidated = true;
      return { ok: false, reason: 'expired' };
    }
    if (!constantTimeEquals(state.code, candidate.trim().toUpperCase())) {
      state.failedAttempts += 1;
      if (state.failedAttempts >= (this.options.maxAttempts ?? DEFAULT_MAX_PAIR_ATTEMPTS)) {
        state.invalidated = true;
        return { ok: false, reason: 'exhausted' };
      }
      return { ok: false, reason: 'invalid' };
    }
    state.consumed = true;
    return { ok: true };
  }

  get state(): PairingCodeState | null {
    return this.current;
  }
}

interface TokenState {
  readonly token: string;
  readonly expiresAtMs: number;
  revoked: boolean;
}

export class MobileTokenStore {
  private readonly tokens = new Map<string, TokenState>();

  constructor(
    private readonly options: {
      readonly ttlMs?: number;
      readonly now?: () => number;
      readonly tokenGenerator?: () => string;
    } = {},
  ) {}

  private nowMs(): number {
    return this.options.now?.() ?? Date.now();
  }

  private generate(): string {
    if (this.options.tokenGenerator !== undefined) return this.options.tokenGenerator();
    return crypto.randomBytes(TOKEN_BYTES).toString('base64url');
  }

  issue(): { token: string; expiresAtMs: number } {
    const token = this.generate();
    const expiresAtMs = this.nowMs() + (this.options.ttlMs ?? DEFAULT_TOKEN_TTL_MS);
    this.tokens.set(token, { token, expiresAtMs, revoked: false });
    return { token, expiresAtMs };
  }

  verify(token: string): boolean {
    const state = this.tokens.get(token);
    if (state === undefined) return false;
    if (state.revoked) return false;
    if (this.nowMs() > state.expiresAtMs) return false;
    return true;
  }

  /** 轮换：发新 token 并**立即吊销**旧 token。 */
  rotate(oldToken: string): { token: string; expiresAtMs: number } | null {
    if (!this.verify(oldToken)) return null;
    this.revoke(oldToken);
    return this.issue();
  }

  revoke(token: string): void {
    const state = this.tokens.get(token);
    if (state !== undefined) state.revoked = true;
  }

  revokeAll(): void {
    for (const state of this.tokens.values()) state.revoked = true;
  }

  get activeCount(): number {
    let count = 0;
    for (const state of this.tokens.values()) {
      if (!state.revoked && this.nowMs() <= state.expiresAtMs) count += 1;
    }
    return count;
  }
}
