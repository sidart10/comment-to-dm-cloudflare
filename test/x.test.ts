import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { runMinute } from '../src/cron.ts';
import { authorizationHeader, oauthSignature, signatureBaseString } from '../src/x/oauth.ts';
import { DMS_PER_15_MIN } from '../src/x/leg.ts';
import { dmText, xWordingProblem } from '../src/x/wording.ts';
import { request } from './support/worker.ts';
import { X_ENV, X_SELF, fakeX, mention, serveMentions } from './support/x.ts';

const TOKEN = 'agent-token-'.padEnd(40, 'x');
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
async function call(path: string, method = 'GET', body?: unknown) {
  const res = await request(`/api/agent${path}`, { method, headers: auth, body: body ? JSON.stringify(body) : undefined, env: { AGENT_API_TOKEN: TOKEN, ...X_ENV } });
  return { status: res.status, json: res.headers.get('Content-Type')?.includes('json') ? JSON.parse(res.text) : null, text: res.text };
}

const POST = '1991000000000000100';
const OTHER_POST = '1991000000000000200';
const FAN = '1992000000000000001';
const FAN2 = '1992000000000000002';
const users = [{ id: FAN, username: 'fan_one' }, { id: FAN2, username: 'fan_two' }, { id: X_SELF, username: 'creatorhandle' }];
const X_WORDING = {
  dm: 'Hey {username}, here it is: https://creator-guides.org/guide',
  replies: ['Sent, check your DMs', 'In your DMs now'],
  dms_closed_reply: 'Your DMs are closed. Open them and reply again.',
};

async function xOffer(slug: string, wording: Record<string, unknown> = X_WORDING, post = POST) {
  const made = await call('/offers', 'POST', { slug, label: slug, link: 'https://creator-guides.org/guide', keywords: ['Guide'], wording: { x: wording } });
  expect(made.status).toBe(201);
  const id = made.json.offer.id as number;
  await call(`/offers/${String(id)}/approve`, 'POST', { note: 'the creator: yes' });
  expect((await call(`/offers/${String(id)}/status`, 'POST', { status: 'active' })).status).toBe(200);
  const attached = await call(`/offers/${String(id)}/attach`, 'POST', { platform: 'x', post_id: post });
  expect(attached.status).toBe(201);
  return { id, legId: attached.json.leg_id as number };
}

/** The minute cron with the X secrets set (or not), `count` times a minute apart. */
async function minutes(count = 1, withSecrets = true) {
  for (let i = 0; i < count; i++) {
    if (i > 0) vi.setSystemTime(Date.now() + 60_000);
    await runMinute(withSecrets ? { ...env, ...X_ENV } : env, Date.now());
  }
}

async function sends() {
  return (await env.DB.prepare('SELECT * FROM x_sends ORDER BY id').all<Record<string, unknown>>()).results;
}
async function events() {
  return (await env.DB.prepare("SELECT kind, offer_id, ref FROM contact_events WHERE platform = 'x' ORDER BY id").all()).results;
}

describe('OAuth 1.0a signing', () => {
  // https://docs.x.com/fundamentals/authentication/oauth-1-0a/creating-a-signature
  const params: [string, string][] = [
    ['status', 'Hello Ladies + Gentlemen, a signed OAuth request!'],
    ['oauth_consumer_key', 'xvz1evFS4wEEPTGEFPHBog'],
    ['oauth_nonce', 'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg'],
    ['oauth_signature_method', 'HMAC-SHA1'],
    ['oauth_timestamp', '1318622958'],
    ['oauth_token', '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb'],
    ['oauth_version', '1.0'],
  ];
  const url = 'https://api.x.com/1.1/statuses/update.json?include_entities=true';

  it("matches X's documented base string and signature", async () => {
    expect(signatureBaseString('POST', url, params)).toBe(
      'POST&https%3A%2F%2Fapi.x.com%2F1.1%2Fstatuses%2Fupdate.json&include_entities%3Dtrue%26oauth_consumer_key%3Dxvz1evFS4wEEPTGEFPHBog%26oauth_nonce%3DkYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg%26oauth_signature_method%3DHMAC-SHA1%26oauth_timestamp%3D1318622958%26oauth_token%3D370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb%26oauth_version%3D1.0%26status%3DHello%2520Ladies%2520%252B%2520Gentlemen%252C%2520a%2520signed%2520OAuth%2520request%2521',
    );
    expect(await oauthSignature('POST', url, params, 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw', 'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE'))
      .toBe('Ls93hJiZbQ3akF3HF3x1Bz8/zU4=');
  });

  it('builds the header with the same signature', async () => {
    const header = await authorizationHeader(
      { apiKey: 'xvz1evFS4wEEPTGEFPHBog', apiSecret: 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw', accessToken: '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb', accessSecret: 'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE' },
      'POST', url, { formParams: [['status', 'Hello Ladies + Gentlemen, a signed OAuth request!']], nonce: 'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg', timestamp: 1318622958 },
    );
    expect(header).toContain('oauth_signature="Ls93hJiZbQ3akF3HF3x1Bz8%2FzU4%3D"');
    expect(header.startsWith('OAuth oauth_consumer_key="xvz1evFS4wEEPTGEFPHBog"')).toBe(true);
  });
});

describe('X wording', () => {
  it('sends the DM wording as written, with no STOP line, and refuses links in public replies', () => {
    expect(dmText({ dm: 'Hi {username} https://a.com' }, 'fan_one')).toBe('Hi fan_one https://a.com');
    expect(dmText({ dm: 'Hi. Reply stop to opt out.' }, 'fan_one')).toBe('Hi. Reply stop to opt out.');
    expect(xWordingProblem({ dm: 'x', replies: ['see creator-guides.org'] })).toMatch(/no links/);
    expect(xWordingProblem({ dm: '' })).toMatch(/required/);
  });
});

describe('the X leg', () => {
  it('sends one DM to a keyword reply, then the public reply, and records the contact', async () => {
    const { id } = await xOffer('VID-x-1');
    serveMentions([mention({ id: '1993000000000000001', authorId: FAN, text: '@creatorhandle GUIDE please', postId: POST })], users);
    await minutes(1);

    expect(fakeX.dms).toHaveLength(1);
    expect(fakeX.dms[0]!.path).toBe(`/2/dm_conversations/with/${FAN}/messages`);
    expect(fakeX.dms[0]!.body).toEqual({ text: 'Hey fan_one, here it is: https://creator-guides.org/guide' });
    expect(fakeX.dms[0]!.authorization).toMatch(/^OAuth oauth_consumer_key="x-consumer-key", .*oauth_signature="/);
    expect(fakeX.callsTo('GET', ['/2', 'users', ':id', 'mentions'].join('/'))[0]!.path).toBe(['/2', 'users', X_SELF, 'mentions'].join('/'));
    expect(fakeX.replies).toHaveLength(1);
    expect(fakeX.replies[0]!.body).toEqual({ text: expect.stringMatching(/DMs/), reply: { in_reply_to_tweet_id: '1993000000000000001' } });
    expect(await sends()).toMatchObject([{ status: 'sent', reply_status: 'ok', offer_id: id, attempts: 1 }]);
    expect(await events()).toEqual([
      { kind: 'commented', offer_id: id, ref: '1993000000000000001' },
      { kind: 'sent', offer_id: id, ref: '1993000000000000001' },
    ]);
    const contact = await env.DB.prepare("SELECT handle FROM contacts WHERE platform = 'x'").first<{ handle: string }>();
    expect(contact?.handle).toBe('fan_one');

    // The next poll asks only for newer mentions.
    await minutes(2);
    expect(fakeX.callsTo('GET', ['/2', 'users', ':id', 'mentions'].join('/')).at(-1)!.query.since_id).toBe('1993000000000000001');

    const status = await call('/status');
    expect(status.json.x).toMatchObject({ configured: true, queue: { sent: 1 }, month: { calls: { dm: 1, reply: 1 } } });
    expect(status.json.x.month.estimated_spend_usd).toBeCloseTo(0.001 + 0.015 + 0.01, 6);
    expect(status.text).not.toContain('fan_one');
    expect(status.text).not.toContain(FAN);
  });

  it('sends nothing to a repeat, a non-keyword reply, a reply to another post, a reply to a reply, or the creator', async () => {
    await xOffer('VID-x-2');
    serveMentions([
      mention({ id: '1993000000000000001', authorId: FAN, text: '@creatorhandle guide', postId: POST }),
      mention({ id: '1993000000000000002', authorId: FAN, text: '@creatorhandle guide again!', postId: POST }),
      mention({ id: '1993000000000000003', authorId: FAN2, text: '@creatorhandle guidebook?', postId: POST }),
      mention({ id: '1993000000000000004', authorId: FAN2, text: '@creatorhandle guide', postId: OTHER_POST }),
      mention({ id: '1993000000000000005', authorId: FAN2, text: '@fan_one @creatorhandle guide', postId: POST, repliedTo: '1993000000000000001' }),
      mention({ id: '1993000000000000006', authorId: X_SELF, text: 'guide', postId: POST }),
      mention({ id: '1993000000000000007', authorId: FAN2, text: '@guide_bot @creatorhandle nice', postId: POST }),
    ], users);
    await minutes(3);
    expect(fakeX.dms.map((c) => c.path)).toEqual([`/2/dm_conversations/with/${FAN}/messages`]);
    expect((await sends()).map((s) => [s.reply_id, s.status])).toEqual([
      ['1993000000000000001', 'sent'],
      ['1993000000000000002', 'skipped'],
    ]);
    expect(fakeX.replies).toHaveLength(1);
  });

  it('a 403 closed-DMs refusal fails, posts the closed-DMs reply once, and is never retried', async () => {
    await xOffer('VID-x-3');
    fakeX.on('POST', '/2/dm_conversations/with/:id/messages', () => ({
      status: 403, json: { type: 'https://api.x.com/2/problems/dm-recipient-not-accepting', title: 'Forbidden', detail: 'The recipient does not accept DMs from you.' },
    }));
    serveMentions([mention({ id: '1993000000000000001', authorId: FAN, text: '@creatorhandle guide', postId: POST })], users);
    await minutes(1);
    expect(await sends()).toMatchObject([{ status: 'failed', problem: 'dm-recipient-not-accepting', reply_status: 'closed_ok' }]);
    expect(fakeX.replies.map((r) => (r.body as { text: string }).text)).toEqual(['Your DMs are closed. Open them and reply again.']);

    // They reply again, still closed: one more try at the DM, but no second closed-DMs reply.
    serveMentions([mention({ id: '1993000000000000009', authorId: FAN, text: '@creatorhandle guide', postId: POST })], users);
    await minutes(5);
    expect(fakeX.dms).toHaveLength(2);
    expect(fakeX.replies).toHaveLength(1);
    expect((await sends()).map((s) => s.status)).toEqual(['failed', 'failed']);
  });

  it('a 429 holds the send and retries it after the reset', async () => {
    await xOffer('VID-x-4');
    let n = 0;
    fakeX.on('POST', '/2/dm_conversations/with/:id/messages', () =>
      ++n === 1
        ? { status: 429, json: { title: 'Too Many Requests' }, headers: { 'x-rate-limit-reset': String(Math.floor(Date.now() / 1000) + 120) } }
        : { status: 201, json: { data: { dm_conversation_id: 'c', dm_event_id: 'e' } } });
    serveMentions([mention({ id: '1993000000000000001', authorId: FAN, text: '@creatorhandle guide', postId: POST })], users);
    await minutes(1);
    expect(await sends()).toMatchObject([{ status: 'retry', attempts: 1 }]);
    await minutes(2);
    expect(fakeX.dms).toHaveLength(1); // still waiting for the reset
    await minutes(2);
    expect(fakeX.dms).toHaveLength(2);
    expect(await sends()).toMatchObject([{ status: 'sent', attempts: 2 }]);
  });

  it('a 5xx retries with backoff; no answer is never retried', async () => {
    await xOffer('VID-x-5');
    let n = 0;
    fakeX.on('POST', '/2/dm_conversations/with/:id/messages', (c) =>
      c.path.includes(FAN2) ? { networkError: true } : ++n === 1 ? { status: 503, json: { title: 'Service Unavailable' } } : { status: 201, json: { data: { dm_event_id: 'e' } } });
    serveMentions([
      mention({ id: '1993000000000000001', authorId: FAN, text: '@creatorhandle guide', postId: POST }),
      mention({ id: '1993000000000000002', authorId: FAN2, text: '@creatorhandle guide', postId: POST }),
    ], users);
    await minutes(8);
    const rows = await sends();
    expect(rows.map((r) => r.status)).toEqual(['sent', 'unsure']);
    expect(fakeX.dms.filter((c) => c.path.includes(FAN2))).toHaveLength(1);
    expect(fakeX.dms.filter((c) => c.path.includes(FAN))).toHaveLength(2);
  });

  it('paces DMs at one a minute, under 15 per 15 minutes', async () => {
    await xOffer('VID-x-6');
    const many = Array.from({ length: 20 }, (_, i) => mention({ id: String(1993000000000000100n + BigInt(i)), authorId: String(1994000000000000000n + BigInt(i)), text: '@creatorhandle guide', postId: POST }));
    serveMentions(many, many.map((m) => ({ id: m.author_id, username: `u${m.author_id.slice(-3)}` })));
    await minutes(1);
    expect(fakeX.dms).toHaveLength(1);
    await minutes(14);
    expect(fakeX.dms).toHaveLength(DMS_PER_15_MIN);
    const times = fakeX.dms.map((c) => c.at);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(60_000);
    // Oldest first.
    expect(fakeX.dms[0]!.path).toContain('1994000000000000000');
    expect((await sends()).filter((s) => s.status === 'queued').length).toBe(20 - fakeX.dms.length);
  });

  it('STOP in a DM stops later offers too', async () => {
    await xOffer('VID-x-7');
    serveMentions([mention({ id: '1993000000000000001', authorId: FAN, text: '@creatorhandle guide', postId: POST })], users);
    await minutes(1);
    expect(fakeX.dms).toHaveLength(1);

    fakeX.on('GET', '/2/dm_events', () => ({ json: { data: [
      { id: '1995000000000000003', event_type: 'MessageCreate', text: '  Stop ', sender_id: FAN },
      { id: '1995000000000000002', event_type: 'MessageCreate', text: 'stop', sender_id: FAN2 }, // never reached by an offer
      { id: '1995000000000000001', event_type: 'MessageCreate', text: 'Hey fan_one…', sender_id: X_SELF },
    ], meta: { result_count: 3 } } }));
    // The DM-events poll runs on minutes divisible by 15.
    vi.setSystemTime(Date.now() + 15 * 60_000 - ((Date.now() / 60_000) % 15) * 60_000);
    await minutes(1);
    expect(fakeX.callsTo('GET', '/2/dm_events')).toHaveLength(1);
    const stopped = (await env.DB.prepare("SELECT platform_user_id FROM contacts WHERE platform = 'x' AND stopped_at IS NOT NULL").all()).results;
    expect(stopped).toEqual([{ platform_user_id: FAN }]);

    await xOffer('VID-x-8', X_WORDING, OTHER_POST);
    serveMentions([mention({ id: '1993000000000000050', authorId: FAN, text: '@creatorhandle guide', postId: OTHER_POST })], users);
    await minutes(3);
    expect(fakeX.dms).toHaveLength(1);
    expect((await sends()).at(-1)).toMatchObject({ status: 'skipped' });
  });

  it('a paused offer or a paused leg sends nothing, and polls nothing', async () => {
    const { id, legId } = await xOffer('VID-x-9');
    await call(`/offers/${String(id)}/status`, 'POST', { status: 'paused' });
    serveMentions([mention({ id: '1993000000000000001', authorId: FAN, text: '@creatorhandle guide', postId: POST })], users);
    await minutes(2);
    expect(fakeX.calls).toHaveLength(0);

    await call(`/offers/${String(id)}/status`, 'POST', { status: 'active' });
    await call(`/offers/${String(id)}/legs/${String(legId)}/active`, 'POST', { active: false });
    await minutes(2);
    expect(fakeX.calls).toHaveLength(0);
  });

  it('holds a queued send while its offer is paused', async () => {
    const { id } = await xOffer('VID-x-10');
    // Two in one minute: the second waits in the queue.
    serveMentions([
      mention({ id: '1993000000000000001', authorId: FAN, text: '@creatorhandle guide', postId: POST }),
      mention({ id: '1993000000000000002', authorId: FAN2, text: '@creatorhandle guide', postId: POST }),
    ], users);
    await minutes(1);
    expect(fakeX.dms).toHaveLength(1);
    await call(`/offers/${String(id)}/status`, 'POST', { status: 'paused' });
    await minutes(3);
    expect(fakeX.dms).toHaveLength(1);
    await call(`/offers/${String(id)}/status`, 'POST', { status: 'active' });
    await minutes(2);
    expect(fakeX.dms).toHaveLength(2);
  });

  it('makes no X calls when any X secret is unset', async () => {
    await xOffer('VID-x-11');
    serveMentions([mention({ id: '1993000000000000001', authorId: FAN, text: '@creatorhandle guide', postId: POST })], users);
    await minutes(3, false);
    await runMinute({ ...env, ...X_ENV, X_ACCESS_SECRET: '' }, Date.now());
    expect(fakeX.calls).toHaveLength(0);
    expect((await call('/status')).json.x.configured).toBe(true);
  });

  it('stops public replies on a leg when X refuses one, and says why', async () => {
    const { legId } = await xOffer('VID-x-12');
    fakeX.on('POST', '/2/tweets', () => ({ status: 403, json: { title: 'Forbidden', detail: 'Reply to this conversation is not allowed because you have not been mentioned or otherwise engaged by the author of the post you are replying to.' } }));
    serveMentions([
      mention({ id: '1993000000000000001', authorId: FAN, text: '@creatorhandle guide', postId: POST }),
      mention({ id: '1993000000000000002', authorId: FAN2, text: '@creatorhandle guide', postId: POST }),
    ], users);
    await minutes(3);
    expect(fakeX.dms).toHaveLength(2);
    expect(fakeX.replies).toHaveLength(1);
    const leg = (await call('/status')).json.x.legs.find((l: { leg_id: number }) => l.leg_id === legId);
    expect(leg.replies_off_reason).toMatch(/not been mentioned/);
    expect((await sends()).map((s) => s.reply_status)).toEqual(['refused', null]);
  });
});
