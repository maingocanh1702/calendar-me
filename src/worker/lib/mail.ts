// Transactional email client using the Resend HTTP API over fetch.
// Writes nothing to the console; choosing this or mail.fake.ts (isDev) is the caller's job.
import type { Env } from './env';

export { declinedEmail, expiredEmail, hostCancelledEmail, receivedEmail, rescheduledEmail } from './emails/guest-email-templates';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  replyTo?: string;
}

/** One HTTP request. The default calls the global fetch; tests pass a fake, so nothing leaves the machine. */
export type MailTransport = (url: string, init: RequestInit) => Promise<Response>;

/** Every failure of sendMail. The message is fixed text: never the key, the recipient, the subject or the response body (R6). */
export class MailError extends Error {
  override name = 'MailError';
}

/**
 * Refuses a CR or LF in `to`, `subject` or `replyTo`: they end up in mail headers, so a line break would inject
 * headers (R5). Shared with mail.fake.ts, so dev and production refuse the same messages.
 */
export function assertNoLineBreaks(msg: MailMessage): void {
  for (const field of ['to', 'subject', 'replyTo'] as const) {
    if (/[\r\n]/.test(msg[field] ?? '')) throw new MailError(`${field} contains a line break`);
  }
}

const RESEND_URL = 'https://api.resend.com/emails';

const fetchTransport: MailTransport = (url, init) => fetch(url, init);

/** Success is HTTP 200 with a body like {"id": "..."}; anything else (including unparsable JSON) is not. */
async function hasMessageId(res: Response): Promise<boolean> {
  try {
    const id = ((await res.json()) as { id?: unknown } | null)?.id;
    return typeof id === 'string' && id !== '';
  } catch {
    return false;
  }
}

/** One request. null = accepted; otherwise why not, and whether sending the same request again may help. */
async function post(transport: MailTransport, init: RequestInit): Promise<{ reason: string; transient: boolean } | null> {
  let res: Response;
  try {
    res = await transport(RESEND_URL, init);
  } catch {
    return { reason: 'network error', transient: true };
  }
  if (res.status === 200) return (await hasMessageId(res)) ? null : { reason: 'no message id', transient: false };
  void res.body?.cancel(); // the body is never read: it is not logged, and an unread body would hold the connection
  return { reason: `status ${res.status}`, transient: res.status === 429 || res.status >= 500 };
}

/**
 * Sends one email as the host (R2). Resolves when Resend accepted it; rejects with MailError when it cannot be
 * sent: missing key or a bad From or line break (before any request, R4, R5), a permanent refusal, or a transient
 * failure (network error, 429, 5xx) twice in a row.
 */
export async function sendMail(env: Env, msg: MailMessage, transport: MailTransport = fetchTransport): Promise<void> {
  assertNoLineBreaks(msg);
  if (!env.RESEND_API_KEY) throw new MailError('RESEND_API_KEY is not set');
  // HOST_NAME and MAIL_FROM are joined into `Name <address>`: a stray bracket or line break would change the header.
  for (const name of ['HOST_NAME', 'MAIL_FROM'] as const) {
    if (/[\r\n<>]/.test(env[name] ?? '')) throw new MailError(`${name} contains a line break or an angle bracket`);
  }

  // Built once: the retry sends the same body with the same Idempotency-Key, so Resend cannot deliver it twice.
  const init: RequestInit = {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      from: `${env.HOST_NAME} <${env.MAIL_FROM}>`,
      to: [msg.to],
      subject: msg.subject,
      text: msg.text,
      html: msg.html,
      ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
    }),
  };

  let failure = await post(transport, init);
  if (failure?.transient) failure = await post(transport, init); // retry once, at once (R3)
  if (failure) throw new MailError(`Resend send failed (${failure.reason})`);
}
