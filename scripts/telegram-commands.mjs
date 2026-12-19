// One-time / post-deploy local helper: registers the bot's `/` command menu on Telegram
// via setMyCommands so Telegram clients show autocomplete for every host command.
// When TELEGRAM_CHAT_ID is provided (recommended), commands are scoped exclusively to that owner chat
// (`BotCommandScopeChat`) and public scopes (`default`, `all_private_chats`) are cleared so strangers see no commands.
// Owner-only: `npm run telegram:commands`. Reads TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID from process.env or
// .dev.vars; never prints or logs the token (or the Bot API URL containing it). Node 20+, built-ins only.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const TELEGRAM_COMMANDS = [
  { command: 'status', description: 'Control Hub: settings, overrides, busy blocks & counts' },
  { command: 'upcoming', description: 'Waiting requests & confirmed upcoming calls' },
  { command: 'busy', description: 'Block busy time on Google Calendar (picker or 1-line)' },
  { command: 'sync', description: 'Reconcile Google Calendar deletions into D1 now' },
  { command: 'slots', description: 'List open slots to copy and share' },
  { command: 'link', description: 'Create a single-use invite link (picker or args)' },
  { command: 'links', description: 'List active invite links with Revoke buttons' },
  { command: 'notice', description: 'Set minimum booking notice (1/6/12/24h)' },
  { command: 'cap', description: 'Set maximum calls per day (1..6)' },
  { command: 'pause', description: 'Pause new bookings (optional duration/reason)' },
  { command: 'resume', description: 'Reopen bookings' },
  { command: 'off', description: 'Mark a date as off (7-day picker or date)' },
  { command: 'hours', description: 'Set custom opening hours (picker or date/ranges)' },
  { command: 'clear', description: 'Remove a date override (picker or date)' },
  { command: 'troubleshoot', description: 'Explain why slots are free or blocked' },
  { command: 'digest', description: 'Configure morning agenda digest (on/off/hour/test)' },
  { command: 'quiet', description: 'Configure quiet hours (silent notifications at night)' },
  { command: 'stats', description: 'Booking volume & outcome stats (7d / 30d / 90d)' },
  { command: 'help', description: 'Show command reference' },
];

export function readDevVars(fileUrl = new URL('../.dev.vars', import.meta.url)) {
  let text;
  try {
    text = readFileSync(fileUrl, 'utf8');
  } catch {
    return {};
  }
  const vars = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) vars[match[1]] = match[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return vars;
}

async function postBotMethod(token, method, body, transport) {
  let res;
  try {
    res = await transport(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    const name = error instanceof Error && error.name ? error.name : 'Error';
    throw new Error(`Telegram ${method} network error (${name})`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || data?.ok !== true) {
    const code = typeof data?.error_code === 'number' ? data.error_code : res.status;
    throw new Error(`Telegram ${method} failed (HTTP ${code})`);
  }
}

/**
 * Registers TELEGRAM_COMMANDS with Telegram Bot API `setMyCommands`.
 * When `chatId` (integer string or number) is supplied, scopes commands strictly to `{ type: 'chat', chat_id }`
 * (`BotCommandScopeChat`) and clears `default` + `all_private_chats` so strangers see no host commands.
 * Rejects with a sanitized Error that never embeds the bot token or URL.
 *
 * @param {string} token
 * @param {typeof fetch} [transport]
 * @param {string | number | undefined} [chatId]
 * @returns {Promise<number>}
 */
export async function registerTelegramCommands(token, transport = fetch, chatId = undefined) {
  if (typeof token !== 'string' || !token.trim() || /[\s/\\?#]/.test(token)) {
    throw new Error('Missing or invalid TELEGRAM_BOT_TOKEN');
  }
  const cleanToken = token.trim();
  const hasChatId = chatId !== undefined && chatId !== null && String(chatId).trim() !== '';
  let scope = { type: 'all_private_chats' };
  if (hasChatId) {
    const parsedChat = Number(String(chatId).trim());
    if (!Number.isSafeInteger(parsedChat) || parsedChat === 0) {
      throw new Error('Invalid TELEGRAM_CHAT_ID');
    }
    scope = { type: 'chat', chat_id: parsedChat };
    // Clear public scopes best-effort so non-owners never see private admin commands.
    for (const pubScope of [{ type: 'default' }, { type: 'all_private_chats' }]) {
      try {
        await postBotMethod(cleanToken, 'deleteMyCommands', { scope: pubScope }, transport);
      } catch {
        // Non-fatal: proceed to set owner chat commands.
      }
    }
  }
  await postBotMethod(cleanToken, 'setMyCommands', { commands: TELEGRAM_COMMANDS, scope }, transport);
  return TELEGRAM_COMMANDS.length;
}

async function main() {
  const devVars = readDevVars();
  const token = process.env.TELEGRAM_BOT_TOKEN || devVars.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID || devVars.TELEGRAM_CHAT_ID;
  if (!token) {
    console.error('Missing TELEGRAM_BOT_TOKEN: set it in the environment or in .dev.vars, then run again.');
    process.exit(1);
  }
  try {
    const count = await registerTelegramCommands(token, fetch, chatId);
    const scopeLabel = chatId ? 'owner chat only (BotCommandScopeChat)' : 'all_private_chats (set TELEGRAM_CHAT_ID to lock to owner)';
    console.log(`Registered ${count} Telegram bot commands (${scopeLabel}).`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Telegram setMyCommands failed.');
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
