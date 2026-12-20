/**
 * Every X API call the Worker makes, and what each costs. X bills
 * pay-per-use from prepaid credits, so each call is counted with an
 * estimated price and the monthly totals go in the `system` table.
 *
 * Prices from https://docs.x.com/x-api/getting-started/pricing, read
 * 2026-11-19: Owned Reads (X v2 users/{id}/mentions for the app owner) $0.001
 * per post, DM Interaction: Create $0.015 per request, DM event read $0.010
 * per event, Post: Create (summoned) $0.010, User read $0.010. Reads are
 * deduplicated within a UTC day, so the estimate errs high.
 */
import type { Env } from '../types.ts';
import { type XCredentials, authorizationHeader } from './oauth.ts';

export const X_API = 'https://api.x.com';
const TIMEOUT_MS = 10_000;

/** Micro-dollars, so the counters stay integers. */
export const PRICE = {
  post_read: 1_000,
  dm: 15_000,
  dm_event_read: 10_000,
  reply: 10_000,
  user_read: 10_000,
} as const;

export type XCallKind = 'mentions' | 'dm' | 'reply' | 'dm_events' | 'me';

export function xCredentials(env: Env): XCredentials | null {
  const apiKey = env.X_API_KEY?.trim();
  const apiSecret = env.X_API_SECRET?.trim();
  const accessToken = env.X_ACCESS_TOKEN?.trim();
  const accessSecret = env.X_ACCESS_SECRET?.trim();
  if (!apiKey || !apiSecret || !accessToken || !accessSecret) return null;
  return { apiKey, apiSecret, accessToken, accessSecret };
}

/** Calls and estimated spend for one run, written to `system` once at the end. */
export class XUsage {
  calls: Record<XCallKind, number> = { mentions: 0, dm: 0, reply: 0, dm_events: 0, me: 0 };
  microUsd = 0;

  add(kind: XCallKind, microUsd: number): void {
    this.calls[kind] += 1;
    this.microUsd += microUsd;
  }

  get empty(): boolean {
    return Object.values(this.calls).every((n) => n === 0);
  }
}

export function usageKey(nowSeconds: number): string {
  return `x_usage:${new Date(nowSeconds * 1000).toISOString().slice(0, 7)}`;
}

/** One statement that adds this run's counts to the month's. */
export function flushUsageStatement(db: D1Database, usage: XUsage, nowSeconds: number): D1PreparedStatement {
  const fields = [...Object.keys(usage.calls), 'micro_usd'];
  const add = { ...usage.calls, micro_usd: usage.microUsd } as Record<string, number>;
  const sets = fields
    .map((f) => `'$.${f}', COALESCE(json_extract(system.value, '$.${f}'), 0) + json_extract(excluded.value, '$.${f}')`)
    .join(', ');
  return db
    .prepare(`INSERT INTO system (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = json_set(system.value, ${sets})`)
    .bind(usageKey(nowSeconds), JSON.stringify(add));
}

export type XAnswer = {
  kind: 'answer';
  status: number;
  json: unknown;
  headers: Headers;
};
/** No usable answer: a network error, a timeout, or a body that broke off. Whether X acted is unknown. */
export type XUnknown = { kind: 'unknown'; status: number; cause: string };
export type XResult = XAnswer | XUnknown;

export async function xFetch(
  creds: XCredentials,
  usage: XUsage,
  kind: XCallKind,
  price: (json: unknown, status: number) => number,
  method: 'GET' | 'POST',
  path: string,
  query: Record<string, string> = {},
  body?: unknown,
): Promise<XResult> {
  const url = new URL(path, X_API);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const headers: Record<string, string> = { Authorization: await authorizationHeader(creds, method, url.toString()) };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(url.toString(), { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    usage.add(kind, price(null, 0));
    return { kind: 'unknown', status: 0, cause: err instanceof Error ? err.message : String(err) };
  }
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    usage.add(kind, price(null, res.status));
    return { kind: 'unknown', status: res.status, cause: `the answer broke off: ${err instanceof Error ? err.message : String(err)}` };
  }
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      if (res.ok) {
        usage.add(kind, price(null, res.status));
        return { kind: 'unknown', status: res.status, cause: 'X answered with something that was not JSON' };
      }
    }
  }
  usage.add(kind, price(json, res.status));
  return { kind: 'answer', status: res.status, json, headers: res.headers };
}

/** X's problem details: `type` like https://api.x.com/2/problems/dm-recipient-not-accepting, plus a title and detail. */
export function problemOf(json: unknown): { type: string | null; detail: string } {
  if (!json || typeof json !== 'object') return { type: null, detail: '' };
  const o = json as Record<string, unknown>;
  const type = typeof o.type === 'string' ? o.type : null;
  const detail = [o.title, o.detail].filter((s): s is string => typeof s === 'string').join(': ');
  return { type, detail: detail.slice(0, 300) };
}

/** The short name of a problem type: `dm-recipient-not-accepting`, `about:blank`. */
export function problemName(type: string | null): string | null {
  if (!type) return null;
  const m = /\/problems\/([\w-]+)$/.exec(type);
  return m ? m[1]! : type;
}

function count(json: unknown, key: 'data'): number {
  const d = json && typeof json === 'object' ? (json as Record<string, unknown>)[key] : undefined;
  return Array.isArray(d) ? d.length : 0;
}

// ---------- typed calls ----------

export type XTweet = {
  id: string;
  text: string;
  author_id?: string;
  conversation_id?: string;
  referenced_tweets?: { type: string; id: string }[];
};
export type XUser = { id: string; username: string };
export type Page<T> = { data: T[]; users: XUser[]; next_token: string | null; newest_id: string | null };

function pageOf<T>(json: unknown): Page<T> {
  const o = (json && typeof json === 'object' ? json : {}) as {
    data?: T[]; includes?: { users?: XUser[] }; meta?: { next_token?: string; newest_id?: string };
  };
  return {
    data: Array.isArray(o.data) ? o.data : [],
    users: Array.isArray(o.includes?.users) ? o.includes.users : [],
    next_token: o.meta?.next_token ?? null,
    newest_id: o.meta?.newest_id ?? null,
  };
}

/** the creator's mentions timeline, which includes every reply to his posts. An Owned Read: $0.001 per post returned. */
export async function getMentions(creds: XCredentials, usage: XUsage, selfId: string, opts: { sinceId: string | null; paginationToken: string | null }) {
  const query: Record<string, string> = {
    max_results: '100',
    'tweet.fields': 'author_id,conversation_id,referenced_tweets,created_at',
    expansions: 'author_id',
    'user.fields': 'username',
  };
  if (opts.sinceId) query.since_id = opts.sinceId;
  if (opts.paginationToken) query.pagination_token = opts.paginationToken;
  const r = await xFetch(creds, usage, 'mentions', (j) => count(j, 'data') * PRICE.post_read, 'GET', ['/2', 'users', encodeURIComponent(selfId), 'mentions'].join('/'), query);
  return r.kind === 'answer' && r.status === 200 ? { ok: true as const, page: pageOf<XTweet>(r.json) } : { ok: false as const, result: r };
}

export async function sendDm(creds: XCredentials, usage: XUsage, participantId: string, text: string): Promise<XResult> {
  return await xFetch(creds, usage, 'dm', () => PRICE.dm, 'POST', `/2/dm_conversations/with/${encodeURIComponent(participantId)}/messages`, {}, { text });
}

export async function postReply(creds: XCredentials, usage: XUsage, inReplyTo: string, text: string): Promise<XResult> {
  return await xFetch(creds, usage, 'reply', (_j, status) => (status >= 200 && status < 300 ? PRICE.reply : 0), 'POST', '/2/tweets', {},
    { text, reply: { in_reply_to_tweet_id: inReplyTo } });
}

export type XDmEvent = { id: string; event_type?: string; text?: string; sender_id?: string };

export async function getDmEvents(creds: XCredentials, usage: XUsage, paginationToken: string | null) {
  const query: Record<string, string> = {
    event_types: 'MessageCreate',
    max_results: '10',
    'dm_event.fields': 'id,event_type,text,sender_id,created_at',
  };
  if (paginationToken) query.pagination_token = paginationToken;
  const r = await xFetch(creds, usage, 'dm_events', (j) => count(j, 'data') * PRICE.dm_event_read, 'GET', '/2/dm_events', query);
  return r.kind === 'answer' && r.status === 200 ? { ok: true as const, page: pageOf<XDmEvent>(r.json) } : { ok: false as const, result: r };
}

export async function getMe(creds: XCredentials, usage: XUsage): Promise<string | null> {
  const r = await xFetch(creds, usage, 'me', () => PRICE.user_read, 'GET', ['/2', 'users', 'me'].join('/'));
  if (r.kind !== 'answer' || r.status !== 200) return null;
  const id = (r.json as { data?: { id?: unknown } } | null)?.data?.id;
  return typeof id === 'string' ? id : null;
}

/** An OAuth 1.0a access token starts with its user's id ("12345-abc..."), which saves a paid X v2 users/me. */
export function selfIdFromToken(accessToken: string): string | null {
  const m = /^(\d+)-/.exec(accessToken);
  return m ? m[1]! : null;
}
