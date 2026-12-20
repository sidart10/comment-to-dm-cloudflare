/** The `x` section of GET /api/agent/status. Counts and ids of posts only: no handles or user ids. */
import type { Env } from '../types.ts';
import { usageKey, xCredentials } from './client.ts';

export async function xStatus(env: Env) {
  const db = env.DB;
  const now = Math.floor(Date.now() / 1000);
  const [legs, queue, recent, sys] = await db.batch([
    db.prepare(
      `SELECT l.id AS leg_id, l.offer_id, l.post_id, l.active, o.status AS offer_status, s.since_id, s.replies_off_at, s.replies_off_reason
       FROM offer_legs l JOIN offers o ON o.id = l.offer_id LEFT JOIN x_leg_state s ON s.leg_id = l.id
       WHERE l.platform = 'x' ORDER BY l.id DESC`,
    ),
    db.prepare('SELECT status, COUNT(*) AS n FROM x_sends GROUP BY status'),
    db.prepare(
      `SELECT id, offer_id, leg_id, status, attempts, problem, error, reply_status, created_at, sent_at
       FROM x_sends ORDER BY id DESC LIMIT 20`,
    ),
    db.prepare("SELECT key, value FROM system WHERE key IN (?, 'x_paused_until', 'x_dm_paused_until')").bind(usageKey(now)),
  ]);
  const values = Object.fromEntries(((sys!.results ?? []) as { key: string; value: string }[]).map((r) => [r.key, r.value]));
  const usage = (() => {
    try {
      return JSON.parse(values[usageKey(now)] ?? '{}') as Record<string, number>;
    } catch {
      return {};
    }
  })();
  const { micro_usd: micro = 0, ...calls } = usage;
  return {
    configured: xCredentials(env) !== null,
    paused_until: Number(values.x_paused_until ?? 0) > now ? Number(values.x_paused_until) : null,
    dm_paused_until: Number(values.x_dm_paused_until ?? 0) > now ? Number(values.x_dm_paused_until) : null,
    legs: legs!.results ?? [],
    queue: Object.fromEntries(((queue!.results ?? []) as { status: string; n: number }[]).map((r) => [r.status, r.n])),
    recent_sends: recent!.results ?? [],
    month: { key: usageKey(now).slice('x_usage:'.length), calls, estimated_spend_usd: Math.round(micro) / 1_000_000 },
  };
}
