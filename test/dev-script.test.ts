// Dev script (L10 / DD-29, READINESS I1, I2): `npm run dev` alone turns on the fake Telegram and the
// local webhook route through dummy `--var` values, and no other script carries them. Vitest never
// reads scripts.dev (it takes bindings from wrangler.toml), so this test is the only pin.
import { describe, expect, it } from 'vitest';
import pkg from '../package.json';

const scripts: Record<string, string> = pkg.scripts;
const TELEGRAM_TOKENS = ['TELEGRAM_CHAT_ID', 'TELEGRAM_WEBHOOK_SECRET', 'dev-local-webhook-secret'];

// `--var KEY:VALUE` pairs of a command; like wrangler, the key ends at the first colon.
const vars = (command: string) =>
  Object.fromEntries([...command.matchAll(/--var ([^\s:]+):(\S+)/g)].map((m) => [m[1], m[2]]));

describe('dev script (L10 / DD-29)', () => {
  it('D1 dev migrates, then runs wrangler dev with DEV_MODE and the two dummy Telegram values', () => {
    expect(scripts.dev.startsWith('npm run migrate:local && wrangler dev')).toBe(true);
    expect(vars(scripts.dev)).toEqual({
      DEV_MODE: '1',
      TELEGRAM_CHAT_ID: '0',
      TELEGRAM_WEBHOOK_SECRET: 'dev-local-webhook-secret',
    });
  });

  it('D2 no script but dev carries the Telegram names or the dummy secret', () => {
    const others = Object.keys(scripts).filter((name) => name !== 'dev');
    expect(others).toContain('build');
    const leaks = others.filter((name) => TELEGRAM_TOKENS.some((token) => scripts[name].includes(token)));
    expect(leaks).toEqual([]);
  });
});
