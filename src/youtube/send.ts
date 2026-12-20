/**
 * Sends the queued YouTube replies, oldest comment first, at most
 * SENDS_PER_RUN a minute with a jittered gap between them, and no more than
 * the day's cap. A reply is one public comment, so it is never sent twice: a
 * reply YouTube never answered is `unsure` and stays that way. Only answered
 * refusals are retried: 5xx and rate limits with backoff, quotaExceeded at
 * the Pacific midnight reset.
 */
import { randomIndex, sleep } from '../crypto.ts';
import { alreadyReached, recordContactEventStatements } from '../offers.ts';
import type { Subrequests } from '../subrequests.ts';
import { classifyRefusal, insertReply } from './api.ts';
import { COST, canReply, holdUntilReset, spendStatement, type QuotaState } from './quota.ts';
import type { YoutubeAuth } from './token.ts';
import { readYoutubeWording, renderReply } from './wording.ts';

export const SENDS_PER_RUN = 2;
export const MAX_ATTEMPTS = 5;
/** A reply still `sending` this long after its call went out was cut off mid-call: its outcome is unknown. */
export const SEND_LEASE_SECONDS = 5 * 60;
/** A comment not answered within this long is dropped; the pinned comment has covered it. */
export const QUEUE_EXPIRY_SECONDS = 7 * 86400;
const SUBREQUESTS_PER_SEND = 7;

/** The gap between two replies in one run: 20 to 30 seconds, so a burst doesn't read as a bot. Tests replace it. */
export const youtubeTiming = {
  gapMs: (): number => 20_000 + randomIndex(10_001),
  sleep: (ms: number): Promise<void> => sleep(ms),
};

export const UNSURE_ERROR = 'YouTube never confirmed this reply, so it may be up. It was not tried again, so nobody gets two.';

type DueRow = {
  id: number;
  comment_id: string;
  offer_id: number;
  leg_id: number;
  channel_id: string | null;
  handle: string | null;
  attempts: number;
  created_at: number;
  offer_status: string | null;
  leg_active: number | null;
  wording: string | null;
};

export type SendContext = { db: D1Database; auth: YoutubeAuth; subrequests: Subrequests; quota: QuotaState };

function backoffSeconds(attempts: number): number {
  return 60 * 2 ** Math.max(0, attempts - 1);
}

export async function drainYoutube(ctx: SendContext, now: number): Promise<void> {
  const { db, subrequests, quota } = ctx;
  if (quota.holdUntil !== null || !subrequests.take(2)) return;
  const [, due] = await db.batch([
    db.prepare(`UPDATE youtube_sends SET status = 'unsure', error = ? WHERE status = 'sending' AND next_attempt_at < ?`).bind(UNSURE_ERROR, now),
    db.prepare(
      `SELECT s.id, s.comment_id, s.offer_id, s.leg_id, s.channel_id, s.handle, s.attempts, s.created_at,
              o.status AS offer_status, l.active AS leg_active, o.wording
       FROM youtube_sends s LEFT JOIN offers o ON o.id = s.offer_id LEFT JOIN offer_legs l ON l.id = s.leg_id
       WHERE s.status IN ('queued', 'retry') AND s.next_attempt_at <= ?
       ORDER BY s.comment_at, s.id LIMIT 20`,
    ).bind(now),
  ]);
  const rows = (due!.results ?? []) as DueRow[];

  // Ended offers and removed legs drop their queue; old comments expire; paused ones wait.
  const drops: D1PreparedStatement[] = [];
  const sendable: DueRow[] = [];
  for (const r of rows) {
    const gone = r.offer_status === null || r.offer_status === 'ended' || r.leg_active === null;
    const wording = r.wording ? readYoutubeWording(r.wording) : null;
    if (gone) drops.push(settle(db, r.id, 'skipped', 'The offer ended or its YouTube leg was removed before the reply went out.', now));
    else if (r.created_at < now - QUEUE_EXPIRY_SECONDS) drops.push(settle(db, r.id, 'skipped', 'Waited more than 7 days; the pinned comment covers it.', now));
    else if (!wording) drops.push(settle(db, r.id, 'failed', 'The offer has no valid YouTube wording.', now));
    else if (r.offer_status === 'active' && r.leg_active === 1) sendable.push(r);
  }
  if (drops.length && subrequests.take(1)) await db.batch(drops);

  let sent = 0;
  for (const r of sendable) {
    if (sent >= SENDS_PER_RUN) break;
    if (!canReply(quota)) {
      // Over the day's cap: everything due waits for the reset, and the next
      // runs skip it without a query.
      if (subrequests.take(1)) {
        await db.prepare(`UPDATE youtube_sends SET next_attempt_at = ? WHERE status IN ('queued', 'retry') AND next_attempt_at <= ?`)
          .bind(quota.resetAt, now).run();
      }
      return;
    }
    if (!subrequests.take(SUBREQUESTS_PER_SEND)) return;
    if (!r.channel_id) {
      await settle(db, r.id, 'skipped', 'The commenter was scrubbed before the reply went out.', now).run();
      continue;
    }
    const reach = await alreadyReached(db, 'youtube', r.channel_id, r.offer_id);
    if (reach.sent || reach.stopped) {
      await settle(db, r.id, 'skipped', 'Already got this offer on YouTube, or said stop.', now).run();
      continue;
    }
    const token = await ctx.auth.get(subrequests, now);
    if (!token) return;
    if (sent > 0) await youtubeTiming.sleep(youtubeTiming.gapMs());

    const at = Math.floor(Date.now() / 1000);
    const claimed = await db.batch([
      db.prepare(`UPDATE youtube_sends SET status = 'sending', attempts = attempts + 1, next_attempt_at = ? WHERE id = ? AND status IN ('queued', 'retry') RETURNING id`)
        .bind(at + SEND_LEASE_SECONDS, r.id),
      spendStatement(db, at, COST.insert, 1),
    ]);
    if (!claimed[0]!.results?.length) continue;
    quota.units += COST.insert;
    quota.replies += 1;
    sent++;

    const wording = readYoutubeWording(r.wording!)!;
    const text = renderReply(wording, r.handle, r.id);
    const res = await insertReply(token, r.comment_id, text);
    const attempts = r.attempts + 1;
    const done = Math.floor(Date.now() / 1000);

    if (res.outcome === 'sent') {
      await db.batch([
        db.prepare(`UPDATE youtube_sends SET status = 'ok', reply_id = ?, error = NULL, next_attempt_at = NULL, sent_at = ? WHERE id = ?`).bind(res.replyId, done, r.id),
        ...recordContactEventStatements(db, { platform: 'youtube', platform_user_id: r.channel_id, handle: r.handle, offer_id: r.offer_id, kind: 'sent', ref: r.comment_id, at: done }),
      ]);
      continue;
    }
    if (res.outcome === 'unknown') {
      console.error('youtube reply unconfirmed', r.id);
      await settle(db, r.id, 'unsure', `${UNSURE_ERROR} (${res.detail})`, done).run();
      continue;
    }
    const why = `YouTube refused the reply (${String(res.error.status)} ${res.error.reason ?? ''}): ${res.error.message}`;
    console.error('youtube reply refused', r.id, res.error.status, res.error.reason);
    const kind = classifyRefusal(res.error);
    if (kind === 'quota') {
      // Nothing was posted; it goes first after the reset, with this try not counted against it.
      const until = await holdUntilReset(db, done);
      quota.holdUntil = until;
      await db.prepare(`UPDATE youtube_sends SET status = 'queued', attempts = attempts - 1, next_attempt_at = ?, error = ? WHERE id = ?`)
        .bind(until, 'Held: the YouTube quota ran out; it goes after the midnight Pacific reset.', r.id).run();
      return;
    }
    if (kind === 'token') await ctx.auth.drop();
    if (kind === 'final' || attempts >= MAX_ATTEMPTS) {
      await settle(db, r.id, 'failed', why, done).run();
      continue;
    }
    await db.prepare(`UPDATE youtube_sends SET status = 'retry', next_attempt_at = ?, error = ? WHERE id = ?`)
      .bind(done + backoffSeconds(attempts), why, r.id).run();
    if (kind === 'token') return;
  }
}

function settle(db: D1Database, id: number, status: 'skipped' | 'failed' | 'unsure', error: string, now: number) {
  return db.prepare('UPDATE youtube_sends SET status = ?, error = ?, next_attempt_at = NULL, sent_at = ? WHERE id = ?').bind(status, error, now, id);
}
