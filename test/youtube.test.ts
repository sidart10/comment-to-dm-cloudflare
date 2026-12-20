import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMinute } from '../src/cron.ts';
import type { Env } from '../src/types.ts';
import { nextPacificMidnight, pacificDay } from '../src/youtube/quota.ts';
import { youtubeTiming } from '../src/youtube/send.ts';
import { youtubeWordingWarnings } from '../src/youtube/wording.ts';
import { OWNER_CHANNEL, google, googleHandlers, quotaExceeded, type FakeThread } from './support/google.ts';
import { network } from './support/meta.ts';
import { DAY, NOW, systemValue } from './support/seed.ts';
import { request, runScheduled } from './support/worker.ts';

const YT_ENV: Env = { ...env, YOUTUBE_CLIENT_ID: 'yt-client-id', YOUTUBE_CLIENT_SECRET: 'yt-client-key', YOUTUBE_REFRESH_TOKEN: 'yt-refresh-value' };
const TOKEN = 'agent-token-'.padEnd(40, 'x');
const VIDEO = 'dQw4w9WgXcQ';
const FAN = 'UCfan0000000000000000001';
const LINK = 'https://creator-guides.org/guide';
const OFFER = {
  slug: 'VID-2026-11-yt-test',
  label: 'Test: guide',
  link: LINK,
  keywords: ['Guide'],
  wording: { youtube: { replies: [`{username} here you go: ${LINK}`, `Here it is, {username}: ${LINK}`] } },
};

async function call(path: string, method = 'GET', body?: unknown, withYoutube = false) {
  const res = await request(`/api/agent${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    env: withYoutube ? { ...YT_ENV, AGENT_API_TOKEN: TOKEN } : { AGENT_API_TOKEN: TOKEN },
  });
  return { status: res.status, json: res.headers.get('Content-Type')?.includes('json') ? JSON.parse(res.text) : null };
}

async function liveYoutubeOffer(offer: Record<string, unknown> = OFFER) {
  const made = await call('/offers', 'POST', offer);
  expect(made.status).toBe(201);
  const id = made.json.offer.id as number;
  await call(`/offers/${String(id)}/approve`, 'POST', { note: 'the creator: yes' });
  expect((await call(`/offers/${String(id)}/status`, 'POST', { status: 'active' })).status).toBe(200);
  const attached = await call(`/offers/${String(id)}/attach`, 'POST', { platform: 'youtube', post_id: VIDEO });
  expect(attached.status).toBe(201);
  return { id, legId: attached.json.leg_id as number, attached: attached.json };
}

let seq = 0;
function comment(over: Partial<FakeThread> = {}): FakeThread {
  seq++;
  const t: FakeThread = {
    id: `Ugx${String(seq).padStart(6, '0')}`,
    videoId: VIDEO,
    text: 'guide please!',
    authorChannelId: FAN,
    handle: '@fan_one',
    publishedAt: Math.floor(Date.now() / 1000) + seq,
    ...over,
  };
  google.threads.push(t);
  return t;
}

/** Moves the clock to the next even minute, when the poll runs, and runs the minute job. */
async function pollMinute(e: Env = YT_ENV) {
  let ms = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
  if ((ms / 60_000) % 2 !== 0) ms += 60_000;
  vi.setSystemTime(ms);
  await runMinute(e, ms);
}

/** One minute later, an odd minute: sends only. */
async function sendMinute(e: Env = YT_ENV) {
  const ms = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
  vi.setSystemTime(ms);
  await runMinute(e, ms);
}

const replies = () => google.callsTo('POST', '/youtube/v3/comments');
const reads = () => google.callsTo('GET', '/youtube/v3/commentThreads');
async function sends() {
  return (await env.DB.prepare('SELECT * FROM youtube_sends ORDER BY id').all<Record<string, unknown>>()).results;
}

beforeEach(() => {
  google.reset();
  network.use(...googleHandlers);
  seq = 0;
  vi.spyOn(youtubeTiming, 'sleep').mockResolvedValue(undefined);
});

afterEach(() => {
  expect(google.unrouted, 'Google request with no fake; add a route in test/support/google.ts').toEqual([]);
});

describe('YouTube leg', () => {
  it('answers a keyword comment once, with a public reply that starts with the @handle', async () => {
    const { id } = await liveYoutubeOffer();
    const c = comment({ text: 'GUIDE pls 🙏' });
    await pollMinute();

    expect(reads()).toHaveLength(1);
    expect(reads()[0]!.query).toMatchObject({ part: 'snippet', videoId: VIDEO, order: 'time', textFormat: 'plainText' });
    expect(replies()).toHaveLength(1);
    const sent = replies()[0]!;
    expect(sent.query).toMatchObject({ part: 'snippet' });
    expect(sent.authorization).toBe('Bearer ya29.fake-1');
    const body = sent.body as { snippet: { parentId: string; textOriginal: string } };
    expect(body.snippet.parentId).toBe(c.id);
    expect(body.snippet.textOriginal.startsWith('@fan_one ')).toBe(true);
    expect(body.snippet.textOriginal).toContain(LINK);

    expect(await sends()).toMatchObject([{ comment_id: c.id, offer_id: id, status: 'ok', attempts: 1 }]);
    const events = (await env.DB.prepare("SELECT kind, offer_id, ref FROM contact_events WHERE platform = 'youtube' ORDER BY kind").all()).results;
    expect(events).toEqual([{ kind: 'commented', offer_id: id, ref: c.id }, { kind: 'sent', offer_id: id, ref: c.id }]);
    const columns = (await env.DB.prepare('PRAGMA table_info(youtube_sends)').all<{ name: string }>()).results.map((r) => r.name);
    expect(columns).not.toContain('text');
  });

  it('puts the handle in front when a reply names it later, and rotates the replies', async () => {
    await liveYoutubeOffer();
    comment({ authorChannelId: 'UCa', handle: '@one' });
    comment({ authorChannelId: 'UCb', handle: '@two' });
    await pollMinute();
    const texts = replies().map((r) => (r.body as { snippet: { textOriginal: string } }).snippet.textOriginal);
    expect(texts).toHaveLength(2);
    expect(texts.every((t) => t.startsWith('@one') || t.startsWith('@two'))).toBe(true);
    expect(new Set(texts.map((t) => t.replace(/@\w+/g, '@x'))).size).toBe(2);
    expect(texts.find((t) => t.startsWith('@two'))).toMatch(/^@two Here it is, @two:|^@two here you go/);
  });

  it('gives a repeat commenter nothing, and never answers a comment twice', async () => {
    await liveYoutubeOffer();
    comment();
    await pollMinute();
    expect(replies()).toHaveLength(1);

    comment({ text: 'guide again?' });
    await pollMinute();
    await pollMinute();
    expect(replies()).toHaveLength(1);
    expect((await sends()).map((s) => s.status)).toEqual(['ok', 'skipped']);
  });

  it('ignores comments without the keyword as a word, and replies under comments', async () => {
    await liveYoutubeOffer();
    comment({ text: 'what a guidebook' });
    comment({ text: 'nice video', replies: [{ id: 'r1', text: 'guide', authorChannelId: 'UCreplier', handle: '@replier' }] });
    await pollMinute();
    expect(reads()).toHaveLength(1);
    expect(replies()).toHaveLength(0);
    expect(await sends()).toEqual([]);
  });

  it("never answers the channel owner's own comment", async () => {
    await liveYoutubeOffer();
    comment({ authorChannelId: OWNER_CHANNEL, handle: '@creatorhandle', text: 'Comment GUIDE and I will send it' });
    await pollMinute();
    expect(replies()).toHaveLength(0);
    expect(await sends()).toEqual([]);
  });

  it('queues past the daily cap and sends the overflow after the midnight Pacific reset', async () => {
    await liveYoutubeOffer();
    await env.DB.prepare('INSERT INTO youtube_quota (day, units, replies) VALUES (?, 7450, 149)').bind(pacificDay(NOW)).run();
    comment({ authorChannelId: 'UCa', handle: '@a' });
    comment({ authorChannelId: 'UCb', handle: '@b' });
    comment({ authorChannelId: 'UCc', handle: '@c' });
    await pollMinute();
    expect(replies()).toHaveLength(1);
    const reset = nextPacificMidnight(NOW);
    expect((await sends()).filter((s) => s.status === 'queued').map((s) => s.next_attempt_at)).toEqual([reset, reset]);

    await sendMinute();
    expect(replies()).toHaveLength(1);

    vi.setSystemTime(reset * 1000 + 30_000);
    await sendMinute();
    expect(replies()).toHaveLength(3);
    expect((await sends()).map((s) => s.status)).toEqual(['ok', 'ok', 'ok']);
    const day = await env.DB.prepare('SELECT units, replies FROM youtube_quota WHERE day = ?').bind(pacificDay(reset + 60)).first();
    expect(day).toEqual({ units: 100, replies: 2 });
  });

  it('holds everything on quotaExceeded until the reset, without retrying', async () => {
    await liveYoutubeOffer();
    google.on('POST', '/youtube/v3/comments', quotaExceeded);
    comment();
    await pollMinute();
    expect(replies()).toHaveLength(1);
    const reset = nextPacificMidnight(NOW);
    expect(Number(await systemValue('youtube_hold_until'))).toBe(reset);
    expect(await sends()).toMatchObject([{ status: 'queued', attempts: 0, next_attempt_at: reset }]);

    google.clearCalls();
    comment({ authorChannelId: 'UCother', handle: '@other' });
    await pollMinute();
    await sendMinute();
    expect(google.calls).toEqual([]);

    google.reset();
    network.use(...googleHandlers);
    google.threads.push({ id: 'Ugxlater', videoId: VIDEO, text: 'guide', authorChannelId: 'UCother', handle: '@other', publishedAt: NOW + 100 });
    vi.setSystemTime(reset * 1000);
    await pollMinute();
    expect(replies().length).toBe(2);
    expect((await sends()).map((s) => s.status)).toEqual(['ok', 'ok']);
  });

  it('sends nothing while the offer or its leg is paused, and sends the held reply on resume', async () => {
    const { id, legId } = await liveYoutubeOffer();
    comment();
    await call(`/offers/${String(id)}/status`, 'POST', { status: 'paused' });
    await pollMinute();
    expect(google.calls).toEqual([]);

    await call(`/offers/${String(id)}/status`, 'POST', { status: 'active' });
    await call(`/offers/${String(id)}/legs/${String(legId)}/active`, 'POST', { active: false });
    await pollMinute();
    expect(google.calls).toEqual([]);

    // Queued before a pause: it waits, then goes on resume.
    await call(`/offers/${String(id)}/legs/${String(legId)}/active`, 'POST', { active: true });
    google.on('POST', '/youtube/v3/comments', { status: 503, json: { error: { code: 503, message: 'backend', errors: [{ reason: 'backendError' }] } } });
    await pollMinute();
    expect(await sends()).toMatchObject([{ status: 'retry', attempts: 1 }]);
    await call(`/offers/${String(id)}/status`, 'POST', { status: 'paused' });
    google.reset();
    network.use(...googleHandlers);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await sendMinute();
    expect(google.calls).toEqual([]);
    await call(`/offers/${String(id)}/status`, 'POST', { status: 'active' });
    await sendMinute();
    expect(replies()).toHaveLength(1);
    expect(await sends()).toMatchObject([{ status: 'ok', attempts: 2 }]);
  });

  it('makes no Google call at all while any of the three secrets is unset', async () => {
    await liveYoutubeOffer();
    comment();
    await pollMinute(env);
    await pollMinute({ ...YT_ENV, YOUTUBE_REFRESH_TOKEN: '' });
    await pollMinute({ ...YT_ENV, YOUTUBE_CLIENT_SECRET: undefined });
    expect(google.calls).toEqual([]);
    expect(await sends()).toEqual([]);
    const status = await call('/status');
    expect(status.json.youtube).toMatchObject({ configured: false });
  });

  it('refreshes the access token, caches it encrypted, and refreshes again near expiry', async () => {
    await liveYoutubeOffer();
    await pollMinute();
    const exchange = google.callsTo('POST', '/token');
    expect(exchange).toHaveLength(1);
    expect(exchange[0]!.body).toEqual({ client_id: 'yt-client-id', client_secret: 'yt-client-key', refresh_token: 'yt-refresh-value', grant_type: 'refresh_token' });
    const cached = await systemValue('youtube_access_token');
    expect(cached).not.toBeNull();
    expect(cached).not.toContain('ya29');

    await pollMinute();
    await pollMinute();
    expect(google.callsTo('POST', '/token')).toHaveLength(1);
    expect(reads().every((r) => r.authorization === 'Bearer ya29.fake-1')).toBe(true);

    vi.setSystemTime(Date.now() + 56 * 60_000);
    await pollMinute();
    expect(google.callsTo('POST', '/token')).toHaveLength(2);
    expect(reads().at(-1)!.authorization).toBe('Bearer ya29.fake-2');
  });

  it('reports a refused login, and stops reporting it once a new refresh token is in', async () => {
    await liveYoutubeOffer();
    google.on('POST', '/token', { status: 400, json: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } });
    await pollMinute();
    const refused = (await call('/status', 'GET', undefined, true)).json.youtube;
    expect(refused.token_error.error).toContain('--for worker');

    const status = await request('/api/agent/status', {
      headers: { Authorization: `Bearer ${TOKEN}` },
      env: { ...YT_ENV, YOUTUBE_REFRESH_TOKEN: 'yt-refresh-new', AGENT_API_TOKEN: TOKEN },
    });
    expect(JSON.parse(status.text).youtube.token_error).toBeNull();
  });

  it('retries a 5xx with backoff, and never retries a reply YouTube never answered', async () => {
    await liveYoutubeOffer();
    google.on('POST', '/youtube/v3/comments', { status: 500, json: { error: { code: 500, message: 'oops', errors: [{ reason: 'backendError' }] } } });
    comment({ authorChannelId: 'UCa', handle: '@a' });
    await pollMinute();
    const [row] = await sends();
    expect(row).toMatchObject({ status: 'retry', attempts: 1 });
    expect(row!.next_attempt_at).toBe(Math.floor(Date.now() / 1000) + 60);

    google.on('POST', '/youtube/v3/comments', { networkError: true });
    await sendMinute();
    await sendMinute();
    await sendMinute();
    expect(replies()).toHaveLength(2);
    expect(await sends()).toMatchObject([{ status: 'unsure', attempts: 2 }]);
  });

  it('reports legs, units, queue counts and the pin reminder, with no handles', async () => {
    const { attached } = await liveYoutubeOffer({ ...OFFER, slug: 'VID-short', wording: { youtube: { replies: [`{username} grab it: ${LINK}`], short: true } } });
    expect(attached.warnings[0]).toContain("don't click");
    comment({ handle: '@secret_fan' });
    await pollMinute();
    const status = await call('/status', 'GET', undefined, true);
    const yt = status.json.youtube;
    expect(yt).toMatchObject({ configured: true, queue: { ok: 1 }, quota: { units_used: 52, replies_sent: 1, reply_cap: 150 } });
    expect(yt.legs[0]).toMatchObject({ video_id: VIDEO, short: true, duration_seconds: 750 });
    expect(yt.legs[0].warnings[0]).toContain("don't click");
    expect(yt.pin_reminder).toContain(VIDEO);
    expect(JSON.stringify(yt)).not.toContain('secret_fan');
    expect(JSON.stringify(yt)).not.toContain(FAN);
  });

  it('scrubs handles and channel ids from send rows after 30 days, from the daily cron', async () => {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO youtube_sends (comment_id, offer_id, leg_id, channel_id, handle, status, created_at) VALUES ('old', 1, 1, 'UCold', '@old', 'ok', ?)`).bind(NOW - 31 * DAY),
      env.DB.prepare(`INSERT INTO youtube_sends (comment_id, offer_id, leg_id, channel_id, handle, status, created_at) VALUES ('new', 1, 1, 'UCnew', '@new', 'ok', ?)`).bind(NOW - 29 * DAY),
    ]);
    await runScheduled('0 3 * * *');
    expect(await sends()).toMatchObject([
      { comment_id: 'old', channel_id: null, handle: null, scrubbed_at: NOW },
      { comment_id: 'new', channel_id: 'UCnew', handle: '@new', scrubbed_at: null },
    ]);
  });

  it('refuses malformed YouTube wording, and warns on a likely Short with a bare link', async () => {
    expect((await call('/offers', 'POST', { ...OFFER, wording: { youtube: { replies: [] } } })).status).toBe(400);
    expect((await call('/offers', 'POST', { ...OFFER, wording: { youtube: { replies: ['x'], short: 'yes' } } })).status).toBe(400);
    expect(youtubeWordingWarnings({ replies: [`hi ${LINK}`] }, LINK, 45)[0]).toContain('may be a Short');
    expect(youtubeWordingWarnings({ replies: ['link is on my profile'], short: true }, LINK, 45)).toEqual([]);
    expect(youtubeWordingWarnings({ replies: [`hi ${LINK}`] }, LINK, 900)).toEqual([]);
  });
});
