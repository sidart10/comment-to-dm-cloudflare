/**
 * The YouTube leg of a DM offer (content-agent #60, #63): someone comments the
 * keyword on the creator's video and gets a public reply, @handle first, that delivers
 * the link. YouTube has no DM API. Off until all three YOUTUBE_* secrets are
 * set; with any missing it makes no calls.
 */
import { nowSeconds } from '../crypto.ts';
import { YOUTUBE_RETENTION_SECONDS, liveLegs } from '../offers.ts';
import { minuteOf } from '../queue.ts';
import type { Subrequests } from '../subrequests.ts';
import type { Env } from '../types.ts';
import { pollYoutube, legStates, pollIntervalSeconds } from './poll.ts';
import { DAILY_UNITS, POLL_UNIT_CEILING, REPLY_CAP, REPLY_UNIT_CEILING, readQuota } from './quota.ts';
import { drainYoutube } from './send.ts';
import { TOKEN_ERROR_KEY, YoutubeAuth, currentTokenError, refreshFingerprint, youtubeConfigured } from './token.ts';
import { PIN_REMINDER, readYoutubeWording, youtubeWordingWarnings } from './wording.ts';

export { youtubeConfigured } from './token.ts';

/** From the minute cron: polls on every second minute, sends every minute. */
export async function runYoutubeMinute(env: Env, scheduledMs: number, subrequests: Subrequests): Promise<void> {
  if (!youtubeConfigured(env) || !subrequests.take(1)) return;
  const now = nowSeconds();
  const quota = await readQuota(env.DB, now);
  if (quota.holdUntil !== null) return;
  const ctx = { db: env.DB, auth: new YoutubeAuth(env), subrequests, quota };
  let carryOn = true;
  if (minuteOf(Math.floor(scheduledMs / 1000)) % 2 === 0) {
    try {
      carryOn = await pollYoutube(ctx, now);
    } catch (err) {
      console.error('youtube poll failed', err instanceof Error ? err.message : err);
    }
  }
  if (carryOn) await drainYoutube(ctx, nowSeconds());
}

/** Daily, beside purgeStaleContacts: YouTube API data is kept 30 days at most, so old send rows lose who they were for. */
export async function scrubYoutubeSends(db: D1Database, now: number): Promise<void> {
  await db
    .prepare('UPDATE youtube_sends SET channel_id = NULL, handle = NULL, scrubbed_at = ?1 WHERE created_at < ?2 AND (channel_id IS NOT NULL OR handle IS NOT NULL)')
    .bind(now, now - YOUTUBE_RETENTION_SECONDS)
    .run();
}

/** For GET /api/agent/status. Counts and ids only; no handle or channel id of a commenter. */
export async function youtubeStatus(env: Env, now: number) {
  const db = env.DB;
  const [quota, legs, states, queue, recent, tokenError] = await Promise.all([
    readQuota(db, now),
    liveLegs(db, 'youtube'),
    legStates(db),
    db.prepare('SELECT status, COUNT(*) AS n FROM youtube_sends GROUP BY status').all<{ status: string; n: number }>(),
    db.prepare(
      'SELECT id, offer_id, leg_id, status, attempts, error, comment_at, created_at, sent_at, next_attempt_at FROM youtube_sends ORDER BY id DESC LIMIT 20',
    ).all(),
    db.prepare('SELECT value FROM system WHERE key = ?').bind(TOKEN_ERROR_KEY).first<{ value: string }>(),
  ]);
  const legRows = legs.map((l) => {
    const s = states.get(l.leg_id);
    const w = readYoutubeWording(l.wording);
    return {
      leg_id: l.leg_id,
      offer_id: l.offer_id,
      video_id: l.post_id,
      short: w?.short ?? null,
      duration_seconds: s?.duration_seconds ?? null,
      last_polled_at: s?.last_polled_at ?? null,
      poll_every_seconds: s ? pollIntervalSeconds(now - s.created_at) : null,
      last_error: s?.last_error ?? null,
      warnings: w ? youtubeWordingWarnings(w, l.link, s?.duration_seconds ?? null) : ['The offer has no valid YouTube wording.'],
    };
  });
  return {
    configured: youtubeConfigured(env),
    // An error recorded against an older refresh token is stale: a new login went in and hasn't been tried yet.
    token_error: currentTokenError(tokenError?.value, env.YOUTUBE_REFRESH_TOKEN?.trim() ? await refreshFingerprint(env.YOUTUBE_REFRESH_TOKEN) : null),
    legs: legRows,
    quota: {
      day: quota.day,
      units_used: quota.units,
      replies_sent: quota.replies,
      reply_cap: REPLY_CAP,
      reply_unit_ceiling: REPLY_UNIT_CEILING,
      poll_unit_ceiling: POLL_UNIT_CEILING,
      daily_units: DAILY_UNITS,
      held_until: quota.holdUntil,
      resets_at: quota.resetAt,
    },
    queue: Object.fromEntries((queue.results ?? []).map((r) => [r.status, r.n])),
    recent_sends: recent.results ?? [],
    pin_reminder: legs.length ? `${PIN_REMINDER} Videos: ${legs.map((l) => l.post_id).join(', ')}.` : PIN_REMINDER,
  };
}

