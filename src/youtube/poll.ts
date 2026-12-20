/**
 * Every second minute: each live YouTube leg's newest top-level comments,
 * read newest first down to the last thread seen. A comment with the offer's
 * keyword (a whole word, any capitals) from someone other than the channel
 * owner is queued for a reply; one from someone the offer already reached, or
 * who said stop, is recorded and answered with nothing. Comment text is read
 * to match and never stored.
 */
import { normalizeCommentText, keywordMatches, parseKeywords } from '../match.ts';
import { liveLegs, recordContactEventStatements } from '../offers.ts';
import type { Subrequests } from '../subrequests.ts';
import { classifyRefusal, listCommentThreads, videoDuration, type YtThread } from './api.ts';
import { COST, canPoll, holdUntilReset, type QuotaState } from './quota.ts';
import type { YoutubeAuth } from './token.ts';
import { readYoutubeWording } from './wording.ts';

/** Up to 500 comments a leg per poll; more than that in two minutes is far past the creator's volume. */
export const MAX_PAGES_PER_POLL = 5;
/**
 * How often a leg is read, by how long ago it was attached. New videos get
 * the comments; polling every old leg every two minutes would spend the
 * replies' quota (720 units a leg a day).
 */
export function pollIntervalSeconds(legAgeSeconds: number): number {
  if (legAgeSeconds < 3 * 86400) return 120;
  if (legAgeSeconds < 14 * 86400) return 600;
  return 1800;
}
/** A first poll reads back to a little before the leg was attached. Older comments are left alone; the pinned comment covers them. */
const FIRST_POLL_LOOKBACK_SECONDS = 5 * 60;
/** The cron fires on the minute, not to the second. */
const POLL_SLACK_SECONDS = 30;
const PENDING = "('queued', 'retry', 'sending', 'ok', 'unsure')";

export type LegState = {
  leg_id: number;
  created_at: number;
  last_thread_id: string | null;
  last_published_at: number | null;
  last_polled_at: number | null;
  duration_seconds: number | null;
  duration_checked_at: number | null;
  last_error: string | null;
};

export type PollContext = { db: D1Database; auth: YoutubeAuth; subrequests: Subrequests; quota: QuotaState };

export async function legStates(db: D1Database): Promise<Map<number, LegState>> {
  const { results } = await db
    .prepare(
      `SELECT l.id AS leg_id, l.created_at, y.last_thread_id, y.last_published_at, y.last_polled_at, y.duration_seconds, y.duration_checked_at, y.last_error
       FROM offer_legs l LEFT JOIN youtube_legs y ON y.leg_id = l.id WHERE l.platform = 'youtube'`,
    )
    .all<LegState>();
  return new Map((results ?? []).map((r) => [r.leg_id, r]));
}

function legStateUpsert(db: D1Database, legId: number, f: Partial<Omit<LegState, 'leg_id' | 'created_at'>>) {
  const keys = Object.keys(f);
  return db
    .prepare(
      `INSERT INTO youtube_legs (leg_id, ${keys.join(', ')}) VALUES (?, ${keys.map(() => '?').join(', ')})
       ON CONFLICT(leg_id) DO UPDATE SET ${keys.map((k) => `${k} = excluded.${k}`).join(', ')}`,
    )
    .bind(legId, ...keys.map((k) => (f as Record<string, unknown>)[k] ?? null));
}

/** Which of these commenters this offer already reached, has queued, or who said stop. One query a chunk. */
async function reachedAmong(db: D1Database, offerId: number, ids: string[], subrequests: Subrequests): Promise<Set<string> | null> {
  const out = new Set<string>();
  for (let i = 0; i < ids.length; i += 40) {
    const chunk = ids.slice(i, i + 40);
    if (!subrequests.take(1)) return null;
    const marks = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(
        `SELECT c.platform_user_id AS id FROM contacts c
         WHERE c.platform = 'youtube' AND c.platform_user_id IN (${marks})
           AND (c.stopped_at IS NOT NULL OR EXISTS (SELECT 1 FROM contact_events e WHERE e.contact_id = c.id AND e.offer_id = ? AND e.kind = 'sent'))
         UNION
         SELECT channel_id AS id FROM youtube_sends WHERE offer_id = ? AND channel_id IN (${marks}) AND status IN ${PENDING}`,
      )
      .bind(...chunk, offerId, offerId, ...chunk)
      .all<{ id: string }>();
    for (const r of results ?? []) out.add(r.id);
  }
  return out;
}

/** Polls every due leg. Returns false when YouTube is held or the token failed, so the caller sends nothing either. */
export async function pollYoutube(ctx: PollContext, now: number): Promise<boolean> {
  const { db, subrequests } = ctx;
  if (!subrequests.take(2)) return true;
  const legs = await liveLegs(db, 'youtube');
  if (!legs.length) return true;
  const states = await legStates(db);
  const due = legs
    .map((leg) => ({ leg, state: states.get(leg.leg_id) }))
    .filter((x): x is { leg: typeof x.leg; state: LegState } => x.state !== undefined)
    .filter(({ state }) => state.last_polled_at === null || now - state.last_polled_at >= pollIntervalSeconds(now - state.created_at) - POLL_SLACK_SECONDS)
    .sort((a, b) => (a.state.last_polled_at ?? 0) - (b.state.last_polled_at ?? 0));

  for (const { leg, state } of due) {
    const wording = readYoutubeWording(leg.wording);
    if (!wording) {
      if (subrequests.take(1)) await legStateUpsert(db, leg.leg_id, { last_polled_at: now, last_error: 'The offer has no valid YouTube wording, so this leg is not read.' }).run();
      continue;
    }
    if (!canPoll(ctx.quota)) return ctx.quota.holdUntil === null;
    const token = await ctx.auth.get(subrequests, now);
    if (!token) return false;
    const writes: D1PreparedStatement[] = [];
    const legUpdate: Parameters<typeof legStateUpsert>[2] = { last_polled_at: now, last_error: null };
    let unitsSpent = 0;

    // Once per leg, the duration: a cross-check on the wording's `short` flag.
    if (state.duration_checked_at === null && canPoll(ctx.quota, COST.videos) && subrequests.take(1)) {
      unitsSpent += COST.videos;
      ctx.quota.units += COST.videos;
      const d = await videoDuration(token, leg.post_id);
      if (d.ok) Object.assign(legUpdate, { duration_seconds: d.seconds, duration_checked_at: now });
    }

    const floor = state.last_published_at ?? state.created_at - FIRST_POLL_LOOKBACK_SECONDS;
    const fresh: YtThread[] = [];
    let newest: YtThread | null = null;
    let pageToken: string | undefined;
    let failed: ReturnType<typeof classifyRefusal> | null = null;
    // Leave room for this leg's matching and writes after the pages.
    for (let page = 0; page < MAX_PAGES_PER_POLL; page++) {
      if (!canPoll(ctx.quota) || subrequests.left < 4 || !subrequests.take(1)) break;
      unitsSpent += COST.list;
      ctx.quota.units += COST.list;
      const res = await listCommentThreads(token, leg.post_id, pageToken);
      if (!res.ok) {
        failed = classifyRefusal(res.error);
        legUpdate.last_error = `YouTube refused the comment read (${String(res.error.status)} ${res.error.reason ?? ''}): ${res.error.message}`.trim();
        console.error('youtube comment read failed', leg.leg_id, res.error.status, res.error.reason);
        break;
      }
      if (page === 0) newest = res.threads[0] ?? null;
      let done = false;
      for (const t of res.threads) {
        if (t.threadId === state.last_thread_id || t.publishedAt < floor) { done = true; break; }
        fresh.push(t);
      }
      if (done || !res.nextPageToken) break;
      pageToken = res.nextPageToken;
    }

    if (failed === null && newest) Object.assign(legUpdate, { last_thread_id: newest.threadId, last_published_at: newest.publishedAt });

    // Oldest first, one comment a person: the queue answers in order.
    const keywords = parseKeywords(leg.keywords);
    const matched = new Map<string, YtThread>();
    for (const t of fresh.reverse()) {
      if (!t.authorChannelId || t.authorChannelId === t.ownerChannelId || !t.canReply) continue;
      const text = normalizeCommentText(t.text);
      if (!keywords.some((k) => keywordMatches(text, k, 'word'))) continue;
      if (!matched.has(t.authorChannelId)) matched.set(t.authorChannelId, t);
      else writes.push(...commented(db, leg.offer_id, t, now));
    }
    const reached = matched.size ? await reachedAmong(db, leg.offer_id, [...matched.keys()], subrequests) : new Set<string>();
    if (reached === null) {
      // Out of subrequests: don't move the watermark, so the next poll reads these again.
      delete legUpdate.last_thread_id;
      delete legUpdate.last_published_at;
    } else {
      for (const [channelId, t] of matched) {
        const repeat = reached.has(channelId);
        writes.push(
          db.prepare(
            `INSERT OR IGNORE INTO youtube_sends (comment_id, offer_id, leg_id, channel_id, handle, status, attempts, next_attempt_at, error, comment_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
          ).bind(t.commentId, leg.offer_id, leg.leg_id, channelId, t.handle, repeat ? 'skipped' : 'queued', repeat ? null : now,
            repeat ? 'Already got this offer on YouTube, or said stop.' : null, t.publishedAt, now),
          ...commented(db, leg.offer_id, t, now),
        );
      }
    }
    writes.push(legStateUpsert(db, leg.leg_id, legUpdate));
    if (unitsSpent) writes.push(db.prepare('INSERT INTO youtube_quota (day, units) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET units = units + excluded.units').bind(ctx.quota.day, unitsSpent));
    // The writes are the last subrequest; one is always kept back for them above.
    subrequests.take(1);
    await db.batch(writes);

    if (failed === 'quota') {
      ctx.quota.holdUntil = await holdUntilReset(db, now);
      return false;
    }
    if (failed === 'token') {
      await ctx.auth.drop();
      return false;
    }
  }
  return true;
}

function commented(db: D1Database, offerId: number, t: YtThread, now: number) {
  return recordContactEventStatements(db, {
    platform: 'youtube', platform_user_id: t.authorChannelId!, handle: t.handle, offer_id: offerId, kind: 'commented', ref: t.commentId, at: Math.min(t.publishedAt, now),
  });
}
