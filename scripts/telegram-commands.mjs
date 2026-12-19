// One-time / post-deploy local helper: registers the bot's `/` command menu on Telegram
// via setMyCommands so Telegram clients show autocomplete for every host command.
// Owner-only: `npm run telegram:commands`. Reads TELEGRAM_BOT_TOKEN from process.env or
// .dev.vars; never prints or logs the token (or the Bot API URL containing it). Node 20+, built-ins only.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const TELEGRAM_COMMANDS = [
  { command: 'status', description: 'Control Hub: settings, overrides, busy blocks & counts' },
  { command: 'upcoming', description: 'Waiting requests & confirmed upcoming calls' },
  { command: 'busy', description: 'Block busy time on Google Calendar (picker or 1-line)' },
  { command: 'slots', description: 'List open slots to copy and share' },
  { command: 'link', description: 'Create a single-use invite link (picker or args)' },
  { command: 'links', description: 'List active invite links with Revoke buttons' },
  { command: 'notice', description: 'Set minimum booking notice (1/6/12/24h)' },
  { command: 'cap', description: 'Set maximum calls per day (1..6)' },
  { command: 'pause', description: 'Pause new bookings with optional reason' },
  { command: 'resume', description: 'Reopen bookings' },
  { command: 'off', description: 'Mark a date as off (7-day picker or date)' },
  { command: 'hours', description: 'Set custom opening hours for a date' },
  { command: 'clear', description: 'Remove a date override (picker or date)' },
  { command: 'troubleshoot', description: 'Explain why slots are free or blocked' },
  { command: 'digest', description: 'Configure morning agenda digest (on/off/hour/test)' },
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

/**
 * Registers TELEGRAM_COMMANDS with Telegram Bot API `setMyCommands` (private chats scope).
 * Rejects with a sanitized Error that never embeds the bot token or URL.
 */
export async function registerTelegramCommands(token, transport = fetch) {
  if (typeof token !== 'string' || !token.trim() || /[\s/\\?#]/.test(token)) {
    throw new Error('Missing or invalid TELEGRAM_BOT_TOKEN');
  }
  let res;
  try {
    res = await transport(`https://api.telegram.org/bot${token.trim()}/setMyCommands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        commands: TELEGRAM_COMMANDS,
        scope: { type: 'all_private_chats' },
      }),
    });
  } catch (error) {
    const name = error instanceof Error && error.name ? error.name : 'Error';
    throw new Error(`Telegram setMyCommands network error (${name})`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || data?.ok !== true) {
    const code = typeof data?.error_code === 'number' ? data.error_code : res.status;
    throw new Error(`Telegram setMyCommands failed (HTTP ${code})`);
  }
  return TELEGRAM_COMMANDS.length;
}

async function main() {
  const token = process.env.TELEGRAM_BOT_TOKEN || readDevVars().TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.error('Missing TELEGRAM_BOT_TOKEN: set it in the environment or in .dev.vars, then run again.');
    process.exit(1);
  }
  try {
    const count = await registerTelegramCommands(token);
    console.log(`Registered ${count} Telegram bot commands (all_private_chats).`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Telegram setMyCommands failed.');
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
