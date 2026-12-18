// GET /api/invite?code=<code> and shared invite link validation.
// Read-only, fail-closed: unknown codes answer 404, revoked/expired/used links answer 410, valid links return
// safe display metadata only (never internal ids, usage counts, or custom_windows_json).
import { isInviteCallMinutes, type TimeWindow } from '../../data/meet';
import { inviteLinkByCode, type InviteLinkRow } from '../lib/db';
import { json, type Env } from '../lib/env';
import { parseWindowsJson } from '../lib/settings';

const INVITE_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;

export type InviteRejectError = 'not_found' | 'link_revoked' | 'link_expired' | 'link_used';

export type InviteResolution =
  | { ok: true; invite: InviteLinkRow; customWindows: TimeWindow[] | null }
  | { ok: false; status: 404 | 410; error: InviteRejectError; message: string };

const isoSeconds = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

/**
 * Resolves an invite code against `invite_links` at `nowMs`.
 * Returns safe refusal codes for unknown (404), revoked/expired/used (410), or the validated active row plus
 * parsed `customWindows` (failing closed with an Error if a stored row has a corrupt call type or windows JSON).
 */
export async function resolveInviteLink(db: D1Database, rawCode: string, nowMs: number): Promise<InviteResolution> {
  const code = rawCode.trim();
  if (!code || !INVITE_CODE_RE.test(code)) {
    return { ok: false, status: 404, error: 'not_found', message: 'This personal link is no longer active.' };
  }
  const row = await inviteLinkByCode(db, code);
  if (!row) {
    return { ok: false, status: 404, error: 'not_found', message: 'This personal link is no longer active.' };
  }
  if (row.revoked_at !== null) {
    return { ok: false, status: 410, error: 'link_revoked', message: 'This personal link is no longer active.' };
  }
  if (row.expires_at <= nowMs) {
    return { ok: false, status: 410, error: 'link_expired', message: 'This personal link is no longer active.' };
  }
  if (row.uses_count >= row.max_uses) {
    return { ok: false, status: 410, error: 'link_used', message: 'This personal link has already been used.' };
  }
  if (!isInviteCallMinutes(row.type)) {
    throw new Error(`invite link has unknown call type ${row.type}`);
  }
  let customWindows: TimeWindow[] | null = null;
  if (row.custom_windows_json !== null) {
    customWindows = parseWindowsJson(row.custom_windows_json);
    if (!customWindows) throw new Error('invite link has invalid custom_windows_json');
  }
  return { ok: true, invite: row, customWindows };
}

/** GET /api/invite?code=<code>: returns safe invite metadata, or 404/410 when inactive. */
export async function handleInviteGet(request: Request, env: Env): Promise<Response> {
  const code = new URL(request.url).searchParams.get('code') ?? '';
  const resolved = await resolveInviteLink(env.DB, code, Date.now());
  if (!resolved.ok) return json({ error: resolved.error, message: resolved.message }, resolved.status);
  const { invite } = resolved;
  return json({
    type: invite.type,
    label: invite.label,
    autoApprove: invite.auto_approve === 1,
    ignoreNotice: invite.ignore_notice === 1,
    expiresAt: isoSeconds(invite.expires_at),
  });
}
