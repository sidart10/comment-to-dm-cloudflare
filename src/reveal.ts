import { decryptAesGcm, nowSeconds, SENDS_PER_MINUTE } from './crypto.ts';
import { getAccount, getRule, insertTap, recordTap, reserveSends, usernameForCommenter } from './db.ts';
import { classifyRefusal, sendDirectMessage } from './meta.ts';
import { fillPlaceholders } from './placeholders.ts';
import { minuteOf } from './queue.ts';
import type { Subrequests } from './subrequests.ts';
import type { Env } from './types.ts';

export const REVEAL_PREFIX = 'reveal:';
/** Instagram's messaging window after the tap is 24 h; stop retrying an hour before it closes. */
export const REVEAL_WINDOW_SECONDS = 23 * 60 * 60;
export const REVEAL_MAX_ATTEMPTS = 4;
const REVEAL_BACKOFF_SECONDS = [60, 5 * 60, 20 * 60];
/** D1 reads/writes plus the one Graph call a reveal can make. */
export const REVEAL_SUBREQUESTS = 9;

type MessagingEvent = {
  sender?: { id?: string | number };
  recipient?: { id?: string | number };
  timestamp?: number;
  postback?: { payload?: string; mid?: string; title?: string };
};

export type Tap = { igUserId: string; senderId: string; ruleId: number; mid: string | null };

/** The button taps in a webhook delivery: `entry[].messaging[]` postbacks whose payload is ours. */
export function tapsIn(payload: unknown): Tap[] {
  const taps: Tap[] = [];
  const bodies = Array.isArray(payload) ? payload : [payload];
  for (const body of bodies) {
    const entries = (body as { entry?: unknown })?.entry;
    if (!Array.isArray(entries)) continue;
    for (const entry of entries as Array<{ id?: string | number; messaging?: MessagingEvent[] }>) {
      if (!Array.isArray(entry.messaging)) continue;
      for (const ev of entry.messaging) {
        const p = ev.postback?.payload;
        if (!p || !p.startsWith(REVEAL_PREFIX)) continue;
        const ruleId = Number(p.slice(REVEAL_PREFIX.length));
        const senderId = ev.sender?.id != null ? String(ev.sender.id) : '';
        const igUserId = ev.recipient?.id != null ? String(ev.recipient.id) : entry.id != null ? String(entry.id) : '';
        if (!Number.isInteger(ruleId) || ruleId <= 0 || !senderId || !igUserId || senderId === igUserId) continue;
        taps.push({ igUserId, senderId, ruleId, mid: ev.postback?.mid ?? null });
      }
    }
  }
  return taps;
}

type TapRow = { id: number; ig_user_id: string; rule_id: number; sender_id: string; tapped_at: number; attempts: number };

/** Records a tap (once per postback mid) and tries its reveal now. */
export async function handleTap(env: Env, tap: Tap, deadline: number, subrequests?: Subrequests): Promise<void> {
  const now = nowSeconds();
  const tapId = await insertTap(env.DB, {
    ig_user_id: tap.igUserId, rule_id: tap.ruleId, sender_id: tap.senderId, mid: tap.mid, tapped_at: now,
  });
  if (tapId == null) return;
  const row: TapRow = { id: tapId, ig_user_id: tap.igUserId, rule_id: tap.ruleId, sender_id: tap.senderId, tapped_at: now, attempts: 0 };
  if (subrequests && !subrequests.take(REVEAL_SUBREQUESTS)) {
    await setRetry(env.DB, row, now, 'no subrequests left in this delivery', false);
    return;
  }
  await attemptReveal(env, row, deadline);
}

/**
 * Sends the rule's message (the link) to whoever tapped its button, inside
 * the window their tap opened. One link per person per rule: a later tap
 * after a successful reveal is recorded as 'duplicate'. A paused rule still
 * keeps the promise to people its opener already reached; a deleted rule
 * sends nothing. Rate limits, holds and transient refusals go back to
 * 'retry' for the minute cron.
 */
export async function attemptReveal(env: Env, row: TapRow, deadline: number): Promise<void> {
  const now = nowSeconds();
  try {
    if (now - row.tapped_at > REVEAL_WINDOW_SECONDS) {
      await recordTap(env.DB, row.id, 'expired', 'the 24-hour messaging window closed before the link could go');
      return;
    }
    const rule = await getRule(env.DB, row.rule_id);
    if (!rule || rule.ig_user_id !== row.ig_user_id) {
      await recordTap(env.DB, row.id, 'skipped', rule ? 'rule belongs to another account' : 'rule deleted');
      return;
    }
    const prior = await env.DB
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM taps WHERE rule_id = ?1 AND sender_id = ?2 AND reveal_status = 'ok' AND id != ?3) AS revealed,
           (SELECT COUNT(*) FROM sent WHERE rule_id = ?1 AND commenter_id = ?2 AND dm_status = 'ok') AS reached`,
      )
      .bind(row.rule_id, row.sender_id, row.id)
      .first<{ revealed: number; reached: number }>();
    if ((prior?.revealed ?? 0) > 0) {
      await recordTap(env.DB, row.id, 'duplicate', 'this person already has the link from this rule');
      return;
    }
    if (rule.active !== 1 && (prior?.reached ?? 0) === 0) {
      await recordTap(env.DB, row.id, 'skipped', 'rule is off and its opener never reached this person');
      return;
    }
    const account = await getAccount(env.DB, row.ig_user_id);
    if (!account || account.active !== 1) {
      await setRetry(env.DB, row, now, 'account not connected', true);
      return;
    }
    if ((await reserveSends(env.DB, row.ig_user_id, minuteOf(now), 1, SENDS_PER_MINUTE, now)) !== 1) {
      await setRetry(env.DB, row, now, 'send budget full or account on hold', false);
      return;
    }
    const token = await decryptAesGcm(env.TOKEN_ENCRYPTION_KEY, account.token_iv, account.access_token_enc);
    const username = (await usernameForCommenter(env.DB, row.sender_id)) ?? undefined;
    const res = await sendDirectMessage(row.ig_user_id, token, row.sender_id, fillPlaceholders(rule.dm_text, username), deadline);
    if (res.outcome === 'sent') {
      await recordTap(env.DB, row.id, 'ok', null);
      return;
    }
    const detail = `${String(res.status)} ${res.body}`.slice(0, 500);
    if (res.outcome === 'not_started') {
      await setRetry(env.DB, row, now, detail, false);
      return;
    }
    if (res.outcome === 'refused' && classifyRefusal(res.status, res.body) !== 'final') {
      await setRetry(env.DB, row, now, detail, true);
      return;
    }
    // 'unknown': it may have gone out, so never sent twice.
    await recordTap(env.DB, row.id, 'failed', detail);
  } catch (err) {
    await setRetry(env.DB, row, now, err instanceof Error ? err.message : String(err), true).catch(() => undefined);
  }
}

async function setRetry(db: D1Database, row: TapRow, now: number, why: string, counts: boolean): Promise<void> {
  const attempts = row.attempts + (counts ? 1 : 0);
  if (attempts >= REVEAL_MAX_ATTEMPTS) {
    await recordTap(db, row.id, 'failed', `gave up after ${String(attempts)} tries: ${why}`);
    return;
  }
  const wait = counts ? REVEAL_BACKOFF_SECONDS[Math.min(attempts - 1, REVEAL_BACKOFF_SECONDS.length - 1)]! : 60;
  await db
    .prepare(`UPDATE taps SET reveal_status = 'retry', error = ?, attempts = ?, next_attempt_at = ? WHERE id = ?`)
    .bind(why.slice(0, 500), attempts, now + wait, row.id)
    .run();
}

/** Minute cron: retries reveals that are due, a few per run, inside the budget. */
export async function retryTaps(env: Env, subrequests: Subrequests, deadline: number): Promise<void> {
  if (!subrequests.take(1)) return;
  const now = nowSeconds();
  const { results } = await env.DB
    .prepare(
      `SELECT id, ig_user_id, rule_id, sender_id, tapped_at, attempts FROM taps
       WHERE reveal_status = 'retry' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 5`,
    )
    .bind(now)
    .all<TapRow>();
  for (const row of results ?? []) {
    if (!subrequests.take(REVEAL_SUBREQUESTS)) return;
    await attemptReveal(env, row, deadline);
  }
}
