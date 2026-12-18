// Request hardening helpers for the guest booking API: text cleaning, SHA-256 hashing,
// HMAC-SHA256 manage tokens, constant-time compare, random URL-safe IDs, same-origin checks,
// bounded body reading, and Turnstile verification.
import { isDev, type Env } from './env';

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
/** Fixed fallback secret used ONLY on localhost when DEV_MODE=1 and MANAGE_TOKEN_SECRET is unset. */
export const DEV_MANAGE_TOKEN_SECRET = 'dev-local-manage-token-secret-not-for-production';

// Control & invisible characters (C0 controls except tab, LF and CR; DEL; C1 controls U+0080–U+009F;
// zero-width marks; bidi embeddings and isolates).
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g;

/** Guest text as stored: invisible and control characters removed, CRLF and CR turned into LF. Never HTML-escaped. */
export const clean = (text: string) => text.replace(INVISIBLE, '').replace(/\r\n?/g, '\n');

/** Links in guest text. */
export const countLinks = (text: string) => (text.match(/(?:https?:\/\/|www\.)/gi) ?? []).length;

/** Lowercase hex SHA-256 of a string: ip_hash, and cancel_token_hash of a manage/cancel token. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** base64url without padding of `bytes` crypto-random bytes: 16 → 22 chars, 32 → 43 chars. */
export function randomId(bytes: number): string {
  const binary = String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes)));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Constant-time string comparison. */
export function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/**
 * Resolves the HMAC secret for deterministic Reschedule/Cancel links:
 * uses `MANAGE_TOKEN_SECRET` when configured, otherwise the fixed local fallback ONLY in DEV_MODE on localhost.
 */
export function resolveManageSecret(
  env: Pick<Env, 'MANAGE_TOKEN_SECRET' | 'DEV_MODE'>,
  request: Request,
): string | null {
  const configured = env.MANAGE_TOKEN_SECRET?.trim();
  if (configured) return configured;
  return isDev(env, request) ? DEV_MANAGE_TOKEN_SECRET : null;
}

/**
 * Deterministic HMAC-SHA256 base64url manage token for `publicId` (43 chars, 256 bits).
 * Never stored in plaintext; its SHA-256 is stored in `cancel_token_hash` and recomputed on Approve
 * to embed Reschedule/Cancel links in the Google Calendar invite.
 */
export async function manageToken(secret: string, publicId: string): Promise<string> {
  if (!secret) throw new Error('manageToken requires a non-empty secret');
  if (!publicId) throw new Error('manageToken requires a non-empty publicId');
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(publicId));
  const binary = String.fromCharCode(...new Uint8Array(sig));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Builds the Reschedule and Cancel self-service URLs for a booking. */
export function manageUrlsFor(siteUrl: string, publicId: string, token: string): { rescheduleUrl: string; cancelUrl: string } {
  const base = siteUrl.replace(/\/$/, '');
  const qs = `id=${encodeURIComponent(publicId)}&token=${encodeURIComponent(token)}`;
  return {
    rescheduleUrl: `${base}/reschedule?${qs}`,
    cancelUrl: `${base}/cancel?${qs}`,
  };
}

/** Same-origin request; in dev a localhost Origin on any port also passes. */
export function sameOrigin(request: Request, dev: boolean): boolean {
  const origin = request.headers.get('origin') ?? '';
  if (origin === new URL(request.url).origin) return true;
  if (!dev) return false;
  try {
    return LOCAL_HOSTS.includes(new URL(origin).hostname);
  } catch {
    return false; // missing or malformed Origin
  }
}

/**
 * The body as text, or null when it is over `maxBytes`: refused from content-length before reading, and
 * counted while reading, since a chunked body has no content-length.
 */
export async function readBodyText(request: Request, maxBytes: number): Promise<string | null> {
  if (Number(request.headers.get('content-length') ?? 0) > maxBytes) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {}); // the answer is 413 whether or not the stream cancels cleanly
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** Cloudflare Turnstile verification: no secret or no token fails without a call; any error fails. */
export async function verifyTurnstile(secret: string | undefined, token: string, ip: string | null): Promise<boolean> {
  if (!secret || !token) return false;
  const form = new FormData();
  form.set('secret', secret);
  form.set('response', token);
  if (ip) form.set('remoteip', ip);
  try {
    const res = await fetch(SITEVERIFY_URL, { method: 'POST', body: form });
    const data = (await res.json()) as { success?: unknown } | null;
    return data?.success === true;
  } catch {
    return false;
  }
}

/** What a log line may say about an error: its class only. Messages can name calendar ids or echo guest input. */
export const errorName = (error: unknown) => (error instanceof Error ? error.constructor.name : typeof error);
