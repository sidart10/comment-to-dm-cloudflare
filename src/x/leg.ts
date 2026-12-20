/**
 * The X leg of a DM offer, run from the minute cron.
 *
 * 1. Poll the creator's mentions timeline for direct replies to each live X leg's
 *    post. The mentions timeline is an Owned Read at $0.001 a post, where
 *    recent search on conversation_id is $0.005 a post, and one mentions call
 *    covers every leg at once, so it is both 5x cheaper and fewer calls.
 * 2. A reply with the keyword as a whole word queues one DM in `x_sends`.
 *    Repeats, and people who already got the offer or said stop, are skipped
 *    silently.
 * 3. At most one DM a minute, and under X's 15 per 15 minutes, oldest first.
 *    A public reply goes out only after X confirms the DM.
 * 4. Every 15 minutes, DM events are read for "stop" from people an X offer
 *    reached.
 *
 * Nothing here runs, and no X call is made, unless all four X secrets are set.
 */
import { alreadyReached, liveLegs, recordContactEventStatements } from '../offers.ts';
import { keywordMatches, normalizeCommentText, parseKeywords } from '../match.ts';
import { minuteOf } from '../queue.ts';
import type { Subrequests } from '../subrequests.ts';
import type { Env } from '../types.ts';
import {
  XUsage,
  type XResult,
  type XTweet,
  flushUsageStatement,
  getDmEvents,
  getMe,
  getMentions,
  postReply,
  problemName,
  problemOf,
  selfIdFromToken,
  sendDm,
  xCredentials,
} from './client.ts';
import type { XCredentials } from './oauth.ts';
import { dmText, fillUsername, pickReply, readXWording } from './wording.ts';

/** Left for the cron's own upkeep after X (3) and this run's usage write (1). */
const RESERVE = 4;
const MAX_MENTION_PAGES = 3;
// Small pages: every event returned is billed at $0.010, and the first poll of each UTC day re-reads a page it saw yesterday.
const MAX_DM_EVENT_PAGES = 3;
/** X allows 15 per 15 minutes per user; one a minute keeps under it, and this keeps a margin for clock skew. */
export const DMS_PER_15_MIN = 14;
const WINDOW_SECONDS = 15 * 60;
const LEASE_SECONDS = 60;
export const MAX_ATTEMPTS = 5;
const APP_PROBLEM_PAUSE_SECONDS = 60 * 60;
const STOP_POLL_EVERY_MINUTES = 15;
/** The DM-events poll runs only while some X offer sent a DM this recently. */
const STOP_POLL_LOOKBACK_SECONDS = 30 * 24 * 3600;
/** Claims a minute may make before a DM: rows skipped as already reached don't use the minute's DM. */
const MAX_CLAIMS_PER_RUN = 3;

/** Refusals that mean the person can't get a DM from the creator right now; the DMs-closed reply may help. */
const CLOSED_DM_PROBLEMS = new Set(['dm-recipient-not-accepting', 'dm-recipient-cannot-receive', 'dm-recipient-encrypted-unavailable']);

const SYSTEM_KEYS = ['x_self_id', 'x_paused_until', 'x_dm_paused_until', 'x_dm_attempts', 'x_dm_events_newest'] as const;
type SystemState = Partial<Record<(typeof SYSTEM_KEYS)[number], string>>;

type Leg = Awaited<ReturnType<typeof liveLegs>>[number] & { since_id: string | null; replies_off_at: number | null };

type Run = {
  env: Env;
  db: D1Database;
  creds: XCredentials;
  usage: XUsage;
  subrequests: Subrequests;
  now: number;
  selfId: string;
  state: SystemState;
};

function can(subrequests: Subrequests, n: number): boolean {
  return subrequests.left - n >= RESERVE && subrequests.take(n);
}

function laterId(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return BigInt(a) >= BigInt(b) ? a : b;
}

function after(id: string, since: string | null): boolean {
  return since === null || BigInt(id) > BigInt(since);
}

/** The reply text without @handles: the leading reply mentions, and any handle that happens to contain a keyword. */
export function replyWords(text: string): string {
  return normalizeCommentText(text.replace(/@\w{1,15}/g, ' '));
}

export function isStop(text: string): boolean {
  return text.trim().toLowerCase() === 'stop';
}

export async function runXMinute(env: Env, subrequests: Subrequests, scheduledMs: number): Promise<void> {
  const creds = xCredentials(env);
  if (!creds) return;
  const db = env.DB;
  const now = Math.floor(Date.now() / 1000);
  const usage = new XUsage();
  if (!can(subrequests, 2)) return;
  const legs = await liveLegs(db, 'x');
  const [sys, legStates, recentSend, waiting] = await db.batch([
    db.prepare(`SELECT key, value FROM system WHERE key IN (${SYSTEM_KEYS.map(() => '?').join(', ')})`).bind(...SYSTEM_KEYS),
    db.prepare("SELECT s.* FROM x_leg_state s JOIN offer_legs l ON l.id = s.leg_id WHERE l.platform = 'x'"),
    db.prepare("SELECT 1 AS yes FROM x_sends WHERE status = 'sent' AND sent_at >= ? LIMIT 1").bind(now - STOP_POLL_LOOKBACK_SECONDS),
    db.prepare("SELECT 1 AS yes FROM x_sends WHERE status IN ('queued', 'retry', 'pending') LIMIT 1"),
  ]);
  const state: SystemState = Object.fromEntries(((sys!.results ?? []) as { key: string; value: string }[]).map((r) => [r.key, r.value]));
  const byLeg = new Map(((legStates!.results ?? []) as { leg_id: number; since_id: string | null; replies_off_at: number | null }[]).map((s) => [s.leg_id, s]));
  const stopPollDue = (recentSend!.results ?? []).length > 0 && minuteOf(Math.floor(scheduledMs / 1000)) % STOP_POLL_EVERY_MINUTES === 0;
  const queueWaiting = (waiting!.results ?? []).length > 0;
  if (!legs.length && !stopPollDue && !queueWaiting) return;

  let selfId = state.x_self_id ?? selfIdFromToken(creds.accessToken);
  const writes: D1PreparedStatement[] = [];
  try {
    if (!selfId) {
      if (!can(subrequests, 1)) return;
      selfId = await getMe(creds, usage);
      if (!selfId) {
        console.error('X: could not read the account id from X v2 users/me');
        return;
      }
      writes.push(systemPut(db, 'x_self_id', selfId));
    }
    const run: Run = { env, db, creds, usage, subrequests, now, selfId, state };
    const paused = Number(state.x_paused_until ?? 0) > now;
    if (legs.length && !paused) {
      await pollReplies(run, legs.map((l) => ({ ...l, since_id: byLeg.get(l.leg_id)?.since_id ?? null, replies_off_at: byLeg.get(l.leg_id)?.replies_off_at ?? null })));
    }
    if (stopPollDue && !paused) await pollStops(run);
    if (!paused && Number(state.x_dm_paused_until ?? 0) <= now) await drain(run);
  } finally {
    if (!usage.empty) writes.push(flushUsageStatement(db, usage, now));
    // The reserve keeps one subrequest for this write.
    if (writes.length && subrequests.take(1)) await db.batch(writes);
  }
}

function systemPut(db: D1Database, key: string, value: string): D1PreparedStatement {
  return db.prepare('INSERT INTO system (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value);
}

// ---------- catching replies ----------

async function pollReplies(run: Run, legs: Leg[]): Promise<void> {
  const { db, creds, usage, subrequests, now, selfId } = run;
  // One call covers every leg, from the oldest leg's mark. A new leg has no mark yet and reads the newest page.
  const marks = legs.map((l) => l.since_id);
  const since = marks.includes(null) ? null : marks.reduce((a, b) => (BigInt(a!) <= BigInt(b!) ? a : b), marks[0]!);
  const byPost = new Map(legs.map((l) => [l.post_id, l]));
  const tweets: XTweet[] = [];
  const handles = new Map<string, string>();
  let newest: string | null = null;
  let token: string | null = null;
  let complete = false;
  for (let page = 0; page < MAX_MENTION_PAGES; page++) {
    if (!can(subrequests, 1)) break;
    const r = await getMentions(creds, usage, selfId, { sinceId: since, paginationToken: token });
    if (!r.ok) {
      await noteCallFailure(run, 'mentions poll', r.result);
      return;
    }
    tweets.push(...r.page.data);
    for (const u of r.page.users) handles.set(u.id, u.username);
    if (page === 0) newest = r.page.newest_id ?? r.page.data[0]?.id ?? null;
    token = r.page.next_token;
    if (!token) { complete = true; break; }
    // A first poll with no mark reads one page: older replies than that are history, not a backlog.
    if (since === null) { complete = true; break; }
  }
  if (!complete && token) console.error('X: more mentions than a minute reads; the oldest of this burst were skipped');

  // X returns newest first; the queue is oldest first, and the first reply from a person is the one that counts.
  tweets.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));
  const stmts: D1PreparedStatement[] = [];
  for (const t of tweets) {
    const repliedTo = t.referenced_tweets?.find((r) => r.type === 'replied_to')?.id;
    const leg = repliedTo ? byPost.get(repliedTo) : undefined;
    if (!leg || !t.author_id || t.author_id === selfId || !after(t.id, leg.since_id)) continue;
    const handle = handles.get(t.author_id) ?? null;
    if (isStop(t.text.replace(/@\w{1,15}/g, ' '))) {
      stmts.push(...recordContactEventStatements(db, { platform: 'x', platform_user_id: t.author_id, handle, offer_id: null, kind: 'stopped', ref: `reply:${t.id}`, at: now }));
      continue;
    }
    const words = replyWords(t.text);
    if (!parseKeywords(leg.keywords).some((k) => keywordMatches(words, k, 'word'))) continue;
    stmts.push(enqueueStatement(db, { replyId: t.id, offerId: leg.offer_id, legId: leg.leg_id, userId: t.author_id, handle, now }));
    stmts.push(...recordContactEventStatements(db, { platform: 'x', platform_user_id: t.author_id, handle, offer_id: leg.offer_id, kind: 'commented', ref: t.id, at: now }));
  }
  for (const l of legs) {
    const mark = laterId(l.since_id, newest);
    if (mark !== l.since_id) {
      stmts.push(db.prepare('INSERT INTO x_leg_state (leg_id, since_id) VALUES (?1, ?2) ON CONFLICT(leg_id) DO UPDATE SET since_id = ?2').bind(l.leg_id, mark));
    }
  }
  // Written in one batch with the marks, so a reply is never marked read without its queue row.
  if (stmts.length && subrequests.take(1)) await db.batch(stmts);
}

/**
 * Queues the DM, or records the reply as skipped when this person already got
 * the offer on X, said stop, or has a DM for it on its way. The same checks as
 * alreadyReached, in SQL, so a burst of replies costs one batch.
 */
function enqueueStatement(db: D1Database, r: { replyId: string; offerId: number; legId: number; userId: string; handle: string | null; now: number }) {
  return db.prepare(
    `WITH d AS (SELECT (
        EXISTS(SELECT 1 FROM contacts c WHERE c.platform = 'x' AND c.platform_user_id = ?4 AND c.stopped_at IS NOT NULL)
        OR EXISTS(SELECT 1 FROM contacts c JOIN contact_events e ON e.contact_id = c.id
                  WHERE c.platform = 'x' AND c.platform_user_id = ?4 AND e.offer_id = ?2 AND e.kind = 'sent')
        OR EXISTS(SELECT 1 FROM x_sends s WHERE s.user_id = ?4 AND s.offer_id = ?2 AND s.status IN ('queued', 'retry', 'pending', 'sent', 'unsure'))
      ) AS reached)
     INSERT INTO x_sends (reply_id, offer_id, leg_id, user_id, handle, status, attempts, next_attempt_at, error, created_at, updated_at)
     SELECT ?1, ?2, ?3, ?4, CASE WHEN d.reached THEN NULL ELSE ?5 END,
            CASE WHEN d.reached THEN 'skipped' ELSE 'queued' END, 0,
            CASE WHEN d.reached THEN NULL ELSE ?6 END,
            CASE WHEN d.reached THEN 'already reached on X for this offer, or said stop' ELSE NULL END, ?6, ?6
     FROM d WHERE true
     ON CONFLICT(reply_id) DO NOTHING`,
  ).bind(r.replyId, r.offerId, r.legId, r.userId, r.handle, r.now);
}

// ---------- STOP in DMs ----------

async function pollStops(run: Run): Promise<void> {
  const { db, creds, usage, subrequests, now, selfId, state } = run;
  const seen = state.x_dm_events_newest ?? null;
  const stops = new Map<string, string>();
  let newest: string | null = null;
  let token: string | null = null;
  for (let page = 0; page < MAX_DM_EVENT_PAGES; page++) {
    if (!can(subrequests, 1)) break;
    const r = await getDmEvents(creds, usage, token);
    if (!r.ok) {
      await noteCallFailure(run, 'DM events poll', r.result);
      return;
    }
    let reachedSeen = false;
    for (const e of r.page.data) {
      newest = laterId(newest, e.id);
      if (!after(e.id, seen)) { reachedSeen = true; continue; }
      if (e.event_type && e.event_type !== 'MessageCreate') continue;
      if (!e.sender_id || e.sender_id === selfId || !isStop(e.text ?? '')) continue;
      if (!stops.has(e.sender_id)) stops.set(e.sender_id, e.id);
    }
    token = r.page.next_token;
    // The first poll reads one page; after that, page back only as far as the last event seen.
    if (!token || reachedSeen || seen === null) break;
  }
  const writes: D1PreparedStatement[] = [];
  if (stops.size) {
    if (!can(subrequests, 1)) return;
    const ids = [...stops.keys()];
    const { results } = await db
      .prepare(`SELECT DISTINCT user_id FROM x_sends WHERE status = 'sent' AND user_id IN (${ids.map(() => '?').join(', ')})`)
      .bind(...ids)
      .all<{ user_id: string }>();
    for (const { user_id } of results ?? []) {
      writes.push(...recordContactEventStatements(db, { platform: 'x', platform_user_id: user_id, offer_id: null, kind: 'stopped', ref: `dm:${stops.get(user_id)!}`, at: now }));
    }
  }
  if (newest && newest !== seen) writes.push(systemPut(db, 'x_dm_events_newest', laterId(seen, newest)!));
  if (writes.length && subrequests.take(1)) await db.batch(writes);
}

// ---------- sending ----------

type Claimed = {
  id: number; reply_id: string; offer_id: number; leg_id: number; user_id: string; handle: string | null; attempts: number;
  wording: string | null; replies_off_at: number | null;
};

/** Attempt times in the last 15 minutes, newest last. */
function recentAttempts(state: SystemState, now: number): number[] {
  try {
    const list = JSON.parse(state.x_dm_attempts ?? '[]') as unknown;
    return Array.isArray(list) ? list.filter((t): t is number => typeof t === 'number' && t > now - WINDOW_SECONDS) : [];
  } catch {
    return [];
  }
}

async function drain(run: Run): Promise<void> {
  const { db, subrequests, now, state } = run;
  const attempts = recentAttempts(state, now);
  const last = attempts.at(-1);
  if (last !== undefined && minuteOf(last) >= minuteOf(now)) return;
  if (attempts.length >= DMS_PER_15_MIN) return;
  for (let i = 0; i < MAX_CLAIMS_PER_RUN; i++) {
    // Claim, reach check, DM, outcome, then possibly a closed-DMs check, reply and its outcome.
    if (subrequests.left - 7 < RESERVE || !subrequests.take(1)) return;
    const [, , claimed] = await db.batch([
      // Ended is final: what it queued is dropped.
      db.prepare(`UPDATE x_sends SET status = 'skipped', error = 'offer ended', next_attempt_at = NULL, updated_at = ?1
                  WHERE status IN ('queued', 'retry') AND offer_id IN (SELECT id FROM offers WHERE status = 'ended')`).bind(now),
      // A send whose Worker stopped mid-call may have gone out: never sent twice.
      db.prepare(`UPDATE x_sends SET status = 'unsure', next_attempt_at = NULL, updated_at = ?1,
                    error = 'The Worker stopped before X answered, so the DM may have gone out. Not tried again.'
                  WHERE status = 'pending' AND next_attempt_at < ?1`).bind(now),
      db.prepare(
        `UPDATE x_sends SET status = 'pending', attempts = attempts + 1, next_attempt_at = ?2, updated_at = ?1
         WHERE id = (SELECT s.id FROM x_sends s JOIN offer_legs l ON l.id = s.leg_id JOIN offers o ON o.id = s.offer_id
                     WHERE s.status IN ('queued', 'retry') AND COALESCE(s.next_attempt_at, 0) <= ?1 AND l.active = 1 AND o.status = 'active'
                     ORDER BY s.id LIMIT 1)
         RETURNING id, reply_id, offer_id, leg_id, user_id, handle, attempts,
                   (SELECT wording FROM offers WHERE offers.id = x_sends.offer_id) AS wording,
                   (SELECT replies_off_at FROM x_leg_state WHERE x_leg_state.leg_id = x_sends.leg_id) AS replies_off_at`,
      ).bind(now, now + LEASE_SECONDS),
    ]);
    const row = (claimed!.results ?? [])[0] as Claimed | undefined;
    if (!row) return;
    if (!subrequests.take(1)) return;
    const reached = await alreadyReached(db, 'x', row.user_id, row.offer_id);
    if (reached.sent || reached.stopped) {
      await finish(run, row, { status: 'skipped', error: reached.stopped ? 'said stop' : 'already reached on X for this offer' }, []);
      continue;
    }
    const wording = row.wording ? readXWording(row.wording) : null;
    if (!wording) {
      await finish(run, row, { status: 'failed', error: 'The offer has no usable X wording.' }, []);
      continue;
    }
    await sendOne(run, row, wording, attempts);
    return;
  }
}

type Outcome = { status: 'sent' | 'failed' | 'retry' | 'unsure' | 'skipped'; error?: string | null; problem?: string | null; dm_event_id?: string | null; next_attempt_at?: number | null };

async function finish(run: Run, row: Claimed, o: Outcome, extra: D1PreparedStatement[]): Promise<void> {
  const { db, now, subrequests } = run;
  const stmts = [
    db.prepare(
      `UPDATE x_sends SET status = ?2, error = ?3, problem = ?4, dm_event_id = COALESCE(?5, dm_event_id), next_attempt_at = ?6,
         sent_at = CASE WHEN ?2 = 'sent' THEN ?7 ELSE sent_at END, updated_at = ?7 WHERE id = ?1`,
    ).bind(row.id, o.status, o.error ?? null, o.problem ?? null, o.dm_event_id ?? null, o.next_attempt_at ?? null, now),
    ...extra,
  ];
  // The claim took this subrequest's place in the budget check.
  subrequests.take(1);
  await db.batch(stmts);
}

function retryAfter(attempts: number, now: number): number {
  return now + Math.min(60 * 2 ** attempts, 3600);
}

function resetAt(headers: Headers, now: number): number {
  const reset = Number(headers.get('x-rate-limit-reset'));
  return Number.isFinite(reset) && reset > now ? Math.min(reset, now + 3600) : now + WINDOW_SECONDS;
}

async function sendOne(run: Run, row: Claimed, wording: NonNullable<ReturnType<typeof readXWording>>, attempts: number[]): Promise<void> {
  const { db, creds, usage, now } = run;
  const r = await sendDm(creds, usage, row.user_id, dmText(wording, row.handle));
  const pacing = systemPut(db, 'x_dm_attempts', JSON.stringify([...attempts, now].slice(-DMS_PER_15_MIN)));

  if (r.kind === 'unknown') {
    await finish(run, row, { status: 'unsure', error: `X never confirmed the DM, which may have gone out, so it was not tried again (${r.cause}).` }, [pacing]);
    return;
  }
  const { type, detail } = problemOf(r.json);
  const problem = problemName(type);
  if (r.status === 201 || r.status === 200) {
    const eventId = (r.json as { data?: { dm_event_id?: unknown } } | null)?.data?.dm_event_id;
    await finish(run, row, { status: 'sent', dm_event_id: typeof eventId === 'string' ? eventId : null }, [
      pacing,
      ...recordContactEventStatements(db, { platform: 'x', platform_user_id: row.user_id, handle: row.handle, offer_id: row.offer_id, kind: 'sent', ref: row.reply_id, at: now }),
    ]);
    const text = pickReply(wording, row.id, row.handle);
    if (text && row.replies_off_at == null) await publicReply(run, row, text, 'ok');
    return;
  }
  if (r.status === 429 || problem === 'dm-rate-limited') {
    const until = resetAt(r.headers, now);
    await finish(run, row, { status: 'retry', error: `X rate limit; retrying after it resets. ${detail}`.trim(), problem, next_attempt_at: until },
      [pacing, systemPut(db, 'x_dm_paused_until', String(until))]);
    return;
  }
  if (r.status === 403 && (problem?.startsWith('dm-') || problem === 'about:blank')) {
    await finish(run, row, { status: 'failed', error: `X refused the DM: ${detail || problem}`, problem }, [pacing]);
    if (problem && CLOSED_DM_PROBLEMS.has(problem) && wording.dms_closed_reply && row.replies_off_at == null) {
      await closedReply(run, row, wording.dms_closed_reply);
    }
    return;
  }
  if (r.status === 401 || r.status === 403) {
    // Not this person's refusal: the app's keys, token or permission. Hold every send for an hour and keep the row.
    await finish(run, row, { status: 'retry', error: `X refused the app (${String(r.status)}): ${detail || 'check the X keys and the app permission'}`, problem,
      next_attempt_at: now + APP_PROBLEM_PAUSE_SECONDS }, [pacing, systemPut(db, 'x_paused_until', String(now + APP_PROBLEM_PAUSE_SECONDS))]);
    return;
  }
  if (r.status >= 500) {
    const gaveUp = row.attempts >= MAX_ATTEMPTS;
    await finish(run, row, gaveUp
      ? { status: 'failed', error: `X kept failing (${String(r.status)}) after ${String(row.attempts)} tries.`, problem }
      : { status: 'retry', error: `X error ${String(r.status)}; retrying. ${detail}`.trim(), problem, next_attempt_at: retryAfter(row.attempts, now) }, [pacing]);
    return;
  }
  await finish(run, row, { status: 'failed', error: `X refused the DM (${String(r.status)}): ${detail}`.trim(), problem }, [pacing]);
}

/** The DMs-closed reply, once per person per offer, never retried. */
async function closedReply(run: Run, row: Claimed, text: string): Promise<void> {
  const { db, subrequests } = run;
  if (!can(subrequests, 1)) return;
  const before = await db
    .prepare("SELECT 1 AS yes FROM x_sends WHERE user_id = ? AND offer_id = ? AND reply_status IN ('closed_ok', 'closed_unsure') LIMIT 1")
    .bind(row.user_id, row.offer_id)
    .first();
  if (before) return;
  await publicReply(run, row, fillUsername(text, row.handle), 'closed_ok');
}

/**
 * One public reply under their post. A 403 means X won't let this app reply
 * there (self-serve apps reply only when summoned), so replies stop for the
 * whole leg and the reason is kept.
 */
async function publicReply(run: Run, row: Claimed, text: string, okStatus: 'ok' | 'closed_ok'): Promise<void> {
  const { db, creds, usage, subrequests, now } = run;
  if (!can(subrequests, 1)) return;
  const r: XResult = await postReply(creds, usage, row.reply_id, text);
  const stmts: D1PreparedStatement[] = [];
  let status: string;
  if (r.kind === 'unknown') status = okStatus === 'ok' ? 'unsure' : 'closed_unsure';
  else if (r.status === 201 || r.status === 200) status = okStatus;
  else if (r.status === 403) {
    status = 'refused';
    const { type, detail } = problemOf(r.json);
    const reason = `X refused a public reply (403${type ? `, ${problemName(type) ?? ''}` : ''}): ${detail}`.slice(0, 300);
    stmts.push(db.prepare(
      `INSERT INTO x_leg_state (leg_id, replies_off_at, replies_off_reason) VALUES (?1, ?2, ?3)
       ON CONFLICT(leg_id) DO UPDATE SET replies_off_at = COALESCE(x_leg_state.replies_off_at, ?2), replies_off_reason = COALESCE(x_leg_state.replies_off_reason, ?3)`,
    ).bind(row.leg_id, now, reason));
  } else status = 'failed';
  stmts.unshift(db.prepare('UPDATE x_sends SET reply_status = ?, updated_at = ? WHERE id = ?').bind(status, now, row.id));
  subrequests.take(1);
  await db.batch(stmts);
}

async function noteCallFailure(run: Run, what: string, r: XResult): Promise<void> {
  const status = r.kind === 'unknown' ? `no answer (${r.cause})` : `${String(r.status)} ${problemOf(r.json).detail}`;
  console.error(`X ${what} failed`, status);
  // A 401/403 on a read is the app's credentials or permission: stop calling for an hour rather than spend every minute on it.
  // A 429 just waits for the next minute; one read a minute is far under X's read limits.
  if (r.kind === 'answer' && (r.status === 401 || r.status === 403)) {
    if (run.subrequests.take(1)) await systemPut(run.db, 'x_paused_until', String(run.now + APP_PROBLEM_PAUSE_SECONDS)).run();
  }
}
