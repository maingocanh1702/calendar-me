/** Worker bindings, `[vars]` from `wrangler.toml`, and owner-set secrets. */
export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  SITE_URL: string;
  HOST_NAME: string;
  /** Sender address of guest emails; shown as `HOST_NAME <MAIL_FROM>`. The domain must be verified in Resend. */
  MAIL_FROM: string;
  /** Comma-separated Google calendar ids whose busy times block slots. */
  GOOGLE_CALENDAR_IDS: string;
  /** Secrets: set by the owner with `npx wrangler secret put`; locally from `.dev.vars`. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REFRESH_TOKEN?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  /** Optional owner Telegram user ID when TELEGRAM_CHAT_ID is a supergroup (defaults to TELEGRAM_CHAT_ID). */
  TELEGRAM_OWNER_ID?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  RESEND_API_KEY?: string;
  TURNSTILE_SECRET?: string;
  IP_SALT?: string;
  /** HMAC secret for deterministic Reschedule/Cancel manage links. */
  MANAGE_TOKEN_SECRET?: string;
  /** `"1"` on a developer machine only; ignored unless the request host is localhost. */
  DEV_MODE?: string;
}

export const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

export const isDev = (env: Pick<Env, 'DEV_MODE'>, request: Request) =>
  env.DEV_MODE === '1' && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(request.url).hostname);
