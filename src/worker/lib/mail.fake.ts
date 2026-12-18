// DEV_MODE mailer (C5, spec §5.4, R7): same signature as sendMail in mail.ts, but nothing leaves the machine.
// The email goes to the console and to the dev_outbox table (migration 0001). It reads no secret and needs
// no RESEND_API_KEY or MAIL_FROM. Choosing this or the real mailer (isDev) is the caller's job.
import type { Env } from './env';
import { assertNoLineBreaks, type MailMessage } from './mail';

export async function sendMail(env: Env, msg: MailMessage): Promise<void> {
  assertNoLineBreaks(msg); // dev and production refuse the same messages (R5)
  console.log(`[dev mail] to: ${msg.to} | subject: ${msg.subject}\n${msg.text}`);
  await env.DB.prepare('INSERT INTO dev_outbox (kind, payload, created_at) VALUES (?, ?, ?)')
    .bind('mail', JSON.stringify(msg), Date.now())
    .run();
}
