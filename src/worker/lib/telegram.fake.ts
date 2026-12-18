// DEV_MODE stand-in for the Telegram Bot API (C5; L6 READINESS C7), the transport shape of telegram.ts: every call
// becomes one console line and one dev_outbox row `telegram.<method>` holding its payload. Nothing leaves the
// machine. A sendMessage is answered with the outbox row id as its message_id. Types only from telegram.ts, so
// there is no runtime import cycle.
import type { Env } from './env';
import type { BotApi } from './telegram';

/** Stores one dev_outbox row and returns its id. */
export async function recordOutbox(env: Env, kind: string, payload: object): Promise<number> {
  const row = await env.DB.prepare('INSERT INTO dev_outbox (kind, payload, created_at) VALUES (?, ?, ?) RETURNING id')
    .bind(kind, JSON.stringify(payload), Date.now())
    .first<{ id: number }>();
  if (!row) throw new Error('dev_outbox insert returned no row');
  return row.id;
}

export const devBotApi: BotApi = async (env, method, payload) => {
  const id = await recordOutbox(env, `telegram.${method}`, payload);
  console.log(`[dev telegram] ${method} (dev_outbox ${id})`);
  return method === 'sendMessage' ? { message_id: id } : true;
};
