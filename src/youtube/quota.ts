/**
 * YouTube's daily quota: 10,000 units per Google project, reset at midnight
 * Pacific. A commentThreads.list or videos.list call costs 1, a reply
 * (comments.insert) 50. Units are counted here before each call, since Google
 * charges a call whether or not it works. The count can't see other users of
 * the same project (the creator's own comment tool), so a quotaExceeded answer still
 * holds everything until the reset.
 */
import { systemGet, systemSet } from '../db.ts';

export const DAILY_UNITS = 10_000;
export const COST = { list: 1, insert: 50, videos: 1 } as const;
/** About 150 replies a day: 7,500 units, leaving room for polling and the creator's own tools. */
export const REPLY_CAP = 150;
/** Replies stop when the day's units would pass this. */
export const REPLY_UNIT_CEILING = 9_000;
/** Polls stop here, keeping the last units for retries and the creator's own tools. */
export const POLL_UNIT_CEILING = 9_800;
const HOLD_KEY = 'youtube_hold_until';

const PT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function ptParts(ms: number) {
  const p = Object.fromEntries(PT.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), h: Number(p.hour), mi: Number(p.minute), s: Number(p.second) };
}

/** Pacific wall clock minus UTC, at that instant. */
function offsetMs(ms: number): number {
  const p = ptParts(ms);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

export function pacificDay(sec: number): string {
  const p = ptParts(sec * 1000);
  return `${String(p.y)}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

/** The next midnight in Pacific time, as unix seconds. Corrected once for a DST change before it. */
export function nextPacificMidnight(sec: number): number {
  const p = ptParts(sec * 1000);
  const wall = Date.UTC(p.y, p.m - 1, p.d + 1);
  let at = wall - offsetMs(sec * 1000);
  at = wall - offsetMs(at);
  return Math.floor(at / 1000);
}

export type QuotaState = { day: string; units: number; replies: number; holdUntil: number | null; resetAt: number };

export async function readQuota(db: D1Database, now: number): Promise<QuotaState> {
  const day = pacificDay(now);
  const [row, hold] = await db.batch([
    db.prepare('SELECT units, replies FROM youtube_quota WHERE day = ?').bind(day),
    db.prepare('SELECT value FROM system WHERE key = ?').bind(HOLD_KEY),
  ]);
  const q = (row!.results?.[0] ?? null) as { units: number; replies: number } | null;
  const h = Number((hold!.results?.[0] as { value?: string } | undefined)?.value ?? 0);
  return { day, units: q?.units ?? 0, replies: q?.replies ?? 0, holdUntil: h > now ? h : null, resetAt: nextPacificMidnight(now) };
}

export function spendStatement(db: D1Database, now: number, units: number, replies = 0): D1PreparedStatement {
  return db
    .prepare('INSERT INTO youtube_quota (day, units, replies) VALUES (?1, ?2, ?3) ON CONFLICT(day) DO UPDATE SET units = units + ?2, replies = replies + ?3')
    .bind(pacificDay(now), units, replies);
}

/** quotaExceeded: nothing more goes to YouTube until the Pacific midnight reset. */
export async function holdUntilReset(db: D1Database, now: number): Promise<number> {
  const until = nextPacificMidnight(now);
  await systemSet(db, HOLD_KEY, String(until));
  return until;
}

export async function heldUntil(db: D1Database, now: number): Promise<number | null> {
  const h = Number((await systemGet(db, HOLD_KEY)) ?? 0);
  return h > now ? h : null;
}

export function canPoll(q: QuotaState, units = COST.list): boolean {
  return q.holdUntil === null && q.units + units <= POLL_UNIT_CEILING;
}

export function canReply(q: QuotaState): boolean {
  return q.holdUntil === null && q.replies < REPLY_CAP && q.units + COST.insert <= REPLY_UNIT_CEILING;
}
