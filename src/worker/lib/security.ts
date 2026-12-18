// Request hardening helpers for the guest booking API: text cleaning, SHA-256 hashing,
// random URL-safe IDs, same-origin checks, bounded body reading, and Turnstile verification.

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

// Comments' set (C0 controls except tab, LF and CR; DEL; zero-width marks; bidi embeddings and isolates)
// plus the C1 controls U+0080–U+009F (R6).
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩]/g;

/** Guest text as stored: invisible and control characters removed, CRLF and CR turned into LF. Never HTML-escaped (R6). */
export const clean = (text: string) => text.replace(INVISIBLE, '').replace(/\r\n?/g, '\n');

/** Links in guest text, counted as comments count them. */
export const countLinks = (text: string) => (text.match(/(?:https?:\/\/|www\.)/gi) ?? []).length;

/** Lowercase hex SHA-256 of a string: ip_hash, and cancel_token_hash of a cancel token (R7; L7 hashes with this). */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** base64url without padding of `bytes` crypto-random bytes: 16 → 22 chars, 32 → 43 chars (R7). */
export function randomId(bytes: number): string {
  const binary = String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes)));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Same-origin request; in dev a localhost Origin on any port also passes (the Astro dev server, as comments). */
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
 * counted while reading, since a chunked body has no content-length (R5 step 3).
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

/** Cloudflare Turnstile as comments: no secret or no token fails without a call; any error fails (R5 step 8). */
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

/** What a log line may say about an error: its class only. Messages can name calendar ids (GoogleError) or echo guest input. */
export const errorName = (error: unknown) => (error instanceof Error ? error.constructor.name : typeof error);
