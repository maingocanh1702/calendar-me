// Telegram Mini App (WebApp) initData HMAC-SHA256 authentication (DD-53).
// Verifies Telegram's signed `initData` payload per https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
// and pins access strictly to the configured owner (`user.id === (TELEGRAM_OWNER_ID || TELEGRAM_CHAT_ID)`).
// Never logs or returns secrets, bot tokens, or raw initData strings.
import { isDev, type Env } from './env';
import { safeEqual } from './security';

/** Maximum allowed age of Telegram `auth_date` (4 hours) to limit bearer-token replay exposure. */
export const TMA_MAX_AUTH_AGE_SEC = 4 * 60 * 60;
/** Maximum allowed future clock skew on `auth_date` (5 minutes). */
export const TMA_MAX_FUTURE_SKEW_SEC = 5 * 60;
/** Hard upper bound on `Authorization: tma <initData>` payload length. */
const MAX_INIT_DATA_CHARS = 8192;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const DIGITS_RE = /^\d+$/;
const AUTH_SCHEME_RE = /^tma\s+(\S[\s\S]*)$/i;

export type VerifyInitDataResult =
  | { ok: true; userId: string; authDate: number }
  | {
      ok: false;
      reason:
        | 'malformed'
        | 'invalid_signature'
        | 'expired'
        | 'future_clock'
        | 'invalid_user'
        | 'forbidden';
    };

export type TgWebAppAuthResult =
  | { ok: true; userId: string; devBypass: boolean }
  | { ok: false; status: 401 | 403 | 503; error: string; message: string };

const enc = new TextEncoder();

async function hmacSha256Raw(keyBytes: BufferSource, message: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', key, enc.encode(message));
}

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Pure verifier for Telegram WebApp `initData`:
 * 1. Rejects empty/oversized inputs, missing/duplicate `hash`/`auth_date`/`user`, and non-64-hex hashes.
 * 2. Computes `secret_key = HMAC_SHA256("WebAppData", botToken)` and `HMAC_SHA256(secret_key, data_check_string)`.
 * 3. Constant-time compares the computed signature against `hash`.
 * 4. Enforces `auth_date` freshness (<= 4h old, <= 5m future skew).
 * 5. Enforces strict owner lock: `String(user.id) === ownerChatId.trim()` via constant-time `safeEqual`.
 */
export async function verifyTelegramInitData(
  rawInitData: string,
  botToken: string,
  ownerChatId: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<VerifyInitDataResult> {
  const token = botToken.trim();
  const owner = ownerChatId.trim();
  if (!rawInitData || !token || !owner || rawInitData.length > MAX_INIT_DATA_CHARS) {
    return { ok: false, reason: 'malformed' };
  }

  const params = new URLSearchParams(rawInitData);
  const hashes = params.getAll('hash');
  const authDates = params.getAll('auth_date');
  const users = params.getAll('user');
  if (hashes.length !== 1 || authDates.length !== 1 || users.length !== 1) {
    return { ok: false, reason: 'malformed' };
  }
  const hash = hashes[0];
  if (!HEX_64_RE.test(hash)) {
    return { ok: false, reason: 'malformed' };
  }

  const pairs: Array<[string, string]> = [];
  for (const [k, v] of params.entries()) {
    if (k === 'hash') continue;
    pairs.push([k, v]);
  }
  if (pairs.length === 0) return { ok: false, reason: 'malformed' };

  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');

  const secretKey = await hmacSha256Raw(enc.encode('WebAppData'), token);
  const expectedSig = await hmacSha256Raw(secretKey, dataCheckString);
  const expectedHex = toHex(expectedSig);

  if (!safeEqual(hash.toLowerCase(), expectedHex)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  const rawAuthDate = authDates[0];
  if (!DIGITS_RE.test(rawAuthDate)) {
    return { ok: false, reason: 'malformed' };
  }
  const authDate = Number(rawAuthDate);
  if (!Number.isSafeInteger(authDate) || authDate <= 0) {
    return { ok: false, reason: 'malformed' };
  }
  if (nowSec - authDate > TMA_MAX_AUTH_AGE_SEC) {
    return { ok: false, reason: 'expired' };
  }
  if (authDate > nowSec + TMA_MAX_FUTURE_SKEW_SEC) {
    return { ok: false, reason: 'future_clock' };
  }

  let parsedUser: unknown;
  try {
    parsedUser = JSON.parse(users[0]);
  } catch {
    return { ok: false, reason: 'invalid_user' };
  }
  if (!parsedUser || typeof parsedUser !== 'object' || Array.isArray(parsedUser)) {
    return { ok: false, reason: 'invalid_user' };
  }
  const userId = (parsedUser as { id?: unknown }).id;
  if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId <= 0) {
    return { ok: false, reason: 'invalid_user' };
  }
  const userIdStr = String(userId);
  if (!safeEqual(userIdStr, owner)) {
    return { ok: false, reason: 'forbidden' };
  }

  return { ok: true, userId: userIdStr, authDate };
}

/**
 * Authenticates a `/api/tg/*` request via `Authorization: tma <initData>`.
 * On localhost with `DEV_MODE=1` and no Authorization header (or unconfigured bot secrets), allows local UI
 * preview without exposing any bypass in production. If an `Authorization` header IS sent alongside configured
 * secrets, it is always verified strictly so tests and local dev can exercise real HMAC validation.
 */
export async function authenticateTgWebApp(
  request: Request,
  env: Pick<Env, 'DEV_MODE' | 'TELEGRAM_BOT_TOKEN' | 'TELEGRAM_CHAT_ID' | 'TELEGRAM_OWNER_ID'>,
  nowMs: number = Date.now(),
): Promise<TgWebAppAuthResult> {
  const dev = isDev(env, request);
  const authHeader = request.headers.get('authorization')?.trim() ?? '';
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
  const ownerChatId = env.TELEGRAM_OWNER_ID?.trim() || env.TELEGRAM_CHAT_ID?.trim() || '';

  if (!authHeader) {
    if (dev) {
      return { ok: true, userId: ownerChatId || 'dev-owner', devBypass: true };
    }
    return {
      ok: false,
      status: 401,
      error: 'unauthorized',
      message: 'Open this calendar from your Telegram bot.',
    };
  }

  const match = AUTH_SCHEME_RE.exec(authHeader);
  if (!match) {
    return {
      ok: false,
      status: 401,
      error: 'unauthorized',
      message: 'Invalid authorization format. Reopen from your Telegram bot.',
    };
  }

  if (!botToken || !ownerChatId) {
    if (dev) {
      return { ok: true, userId: 'dev-owner', devBypass: true };
    }
    return {
      ok: false,
      status: 503,
      error: 'not_configured',
      message: 'Telegram Mini App authentication is not configured.',
    };
  }

  const verified = await verifyTelegramInitData(match[1], botToken, ownerChatId, Math.floor(nowMs / 1000));
  if (!verified.ok) {
    if (verified.reason === 'forbidden') {
      return {
        ok: false,
        status: 403,
        error: 'forbidden',
        message: 'Only the calendar owner can view or edit this schedule.',
      };
    }
    if (verified.reason === 'expired') {
      return {
        ok: false,
        status: 401,
        error: 'session_expired',
        message: 'Telegram session expired. Close and reopen the calendar from your bot.',
      };
    }
    return {
      ok: false,
      status: 401,
      error: 'unauthorized',
      message: 'Could not verify Telegram session. Reopen from your bot.',
    };
  }

  return { ok: true, userId: verified.userId, devBypass: false };
}
