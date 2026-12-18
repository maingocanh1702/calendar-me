// One-time local helper: obtains the Google OAuth refresh token for the Cloudflare Worker.
// Run `npm run google:auth` with `npm run dev` stopped (both listen on localhost:8787).
// Reads GOOGLE_CLIENT_ID/SECRET from the environment, else from `.dev.vars`; prints the consent URL;
// receives Google's redirect on localhost; exchanges the code and prints only the refresh token.
// Writes no file. Node 20+, built-ins only.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const PORT = 8787;
const CALLBACK_PATH = '/api/google/callback';
const REDIRECT_URI = `http://localhost:${PORT}${CALLBACK_PATH}`;
const SCOPES = 'https://www.googleapis.com/auth/calendar.freebusy https://www.googleapis.com/auth/calendar.events';

// .dev.vars as KEY=VALUE lines (values may be quoted); {} when the file cannot be read.
function readDevVars() {
  let text;
  try {
    text = readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8');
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

let devVars;
const setting = (name) => process.env[name] || (devVars ??= readDevVars())[name];
const clientId = setting('GOOGLE_CLIENT_ID');
const clientSecret = setting('GOOGLE_CLIENT_SECRET');
const missing = [];
if (!clientId) missing.push('GOOGLE_CLIENT_ID');
if (!clientSecret) missing.push('GOOGLE_CLIENT_SECRET');
if (missing.length) {
  console.error(`Missing ${missing.join(' and ')}: put them in the environment or in .dev.vars, then run again.`);
  process.exit(1);
}

// Random per run: only Google's redirect for this consent carries it (CSRF guard).
const state = randomBytes(16).toString('hex');
const consentUrl = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
  client_id: clientId,
  redirect_uri: REDIRECT_URI,
  response_type: 'code',
  scope: SCOPES,
  access_type: 'offline',
  prompt: 'consent',
  state,
})}`;

// Answers the browser in plain text (never with a token) and exits once the page is sent.
function finish(res, status, page, exitCode) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(page, () => process.exit(exitCode));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, REDIRECT_URI);
  if (url.pathname !== CALLBACK_PATH) {
    res.writeHead(404).end();
    return;
  }
  if (url.searchParams.get('state') !== state) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('Invalid state.');
    return;
  }
  const error = url.searchParams.get('error');
  if (error) {
    console.error(`Google returned an error: ${error}`);
    finish(res, 400, 'Google returned an error, see the terminal.', 1);
    return;
  }
  try {
    const answer = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({
        code: url.searchParams.get('code') ?? '',
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: REDIRECT_URI,
        grant_type: 'authorization_code',
      }),
    });
    const data = await answer.json().catch(() => null);
    const refreshToken = data?.refresh_token;
    if (typeof refreshToken !== 'string' || !refreshToken) {
      // Never print the answer itself: it can hold an access token.
      const reason = typeof data?.error === 'string' ? `, ${data.error}` : '';
      console.error(`Google sent no refresh token (HTTP ${answer.status}${reason}). Run npm run google:auth again.`);
      finish(res, 502, 'No refresh token received, see the terminal.', 1);
      return;
    }
    // The owner can untick a permission on the consent screen: check what Google granted (`scope`,
    // space-separated) and keep the token unprinted unless both scopes are there.
    const granted = typeof data.scope === 'string' ? data.scope.split(/\s+/) : [];
    const notGranted = SCOPES.split(' ').filter((scope) => !granted.includes(scope));
    if (notGranted.length) {
      console.error(`Google did not grant ${notGranted.join(' and ')}. Run npm run google:auth again and allow both permissions.`);
      finish(res, 400, 'Not all permissions were granted, see the terminal.', 1);
      return;
    }
    console.log(`\nRefresh token:\n\n${refreshToken}\n`);
    console.log('Store it as a Worker secret:');
    console.log('  npx wrangler secret put GOOGLE_REFRESH_TOKEN');
    console.log('and paste the token when asked. Do not save it in a file.');
    finish(res, 200, 'Done, return to the terminal', 0);
  } catch (e) {
    console.error(`Token exchange failed: ${e.message}`);
    finish(res, 502, 'Token exchange failed, see the terminal.', 1);
  }
});

server.on('error', (e) => {
  console.error(
    e.code === 'EADDRINUSE'
      ? `Port ${PORT} is busy: stop npm run dev (wrangler dev), then run npm run google:auth again.`
      : `Cannot listen on localhost:${PORT}: ${e.message}`,
  );
  process.exit(1);
});

server.listen(PORT, 'localhost', () => {
  console.log("Open this URL, sign in with the calendar owner's Google account and allow access:\n");
  console.log(`${consentUrl}\n`);
  console.log(`Waiting for Google on ${REDIRECT_URI} (Ctrl+C to stop) ...`);
});
