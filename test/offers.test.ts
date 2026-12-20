import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { checkOfferLinks, recordEmail, syncInstagramContacts } from '../src/offers.ts';
import { Subrequests } from '../src/subrequests.ts';
import { meta } from './support/meta.ts';
import { IG_USER, NOW, seedAccount, seedQueued, sentRow } from './support/seed.ts';
import { commentPayload, postWebhook, request, runMinutes } from './support/worker.ts';

const TOKEN = 'agent-token-'.padEnd(40, 'x');
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
async function call(path: string, method = 'GET', body?: unknown) {
  const res = await request(`/api/agent${path}`, { method, headers: auth, body: body ? JSON.stringify(body) : undefined, env: { AGENT_API_TOKEN: TOKEN } });
  return { status: res.status, json: res.headers.get('Content-Type')?.includes('json') ? JSON.parse(res.text) : null, text: res.text };
}

const POST_ID = '18000000000000777';
const FAN = '9100000000000007';
const OFFER = {
  slug: 'VID-2026-11-test',
  label: 'Test: guide',
  link: 'https://creator-guides.org/guide',
  keywords: ['Guide'],
  wording: { instagram: { opener: 'Hey {username}! Tap below.', button: 'Send me the guide', dm: 'Here you go https://creator-guides.org/guide', replies: ['Check your DMs 📩', 'Sent 🙌'] } },
};
const dmCalls = () => meta.callsTo('POST', '/:id/messages');
const replyCalls = () => meta.callsTo('POST', '/:id/replies');

/** A live offer on the seeded account, attached to POST_ID. */
async function liveOffer() {
  await seedAccount();
  const made = await call('/offers', 'POST', OFFER);
  expect(made.status).toBe(201);
  const id = made.json.offer.id as number;
  await call(`/offers/${String(id)}/approve`, 'POST', { note: 'the creator: yes' });
  expect((await call(`/offers/${String(id)}/status`, 'POST', { status: 'active' })).status).toBe(200);
  const attached = await call(`/offers/${String(id)}/attach`, 'POST', { platform: 'instagram', post_id: POST_ID });
  expect(attached.status).toBe(201);
  return { id, ruleId: attached.json.rule_id as number };
}

describe('DM offers', () => {
  it('starts paused and unapproved, and goes on only once approved', async () => {
    await seedAccount();
    const made = await call('/offers', 'POST', OFFER);
    expect(made.json.offer).toMatchObject({ status: 'paused', approval: 'unapproved', keywords: ['guide'] });
    const id = String(made.json.offer.id);
    expect((await call(`/offers/${id}/status`, 'POST', { status: 'active' })).status).toBe(409);
    await call(`/offers/${id}/approve`, 'POST', { note: 'the creator: yes' });
    const on = await call(`/offers/${id}/status`, 'POST', { status: 'active' });
    expect(on.json.offer).toMatchObject({ status: 'active', approval: 'approved', approved_note: 'the creator: yes' });
  });

  it('refuses short keywords and a second live offer for the same video', async () => {
    await seedAccount();
    expect((await call('/offers', 'POST', { ...OFFER, keywords: ['ai'] })).status).toBe(400);
    expect((await call('/offers', 'POST', OFFER)).status).toBe(201);
    expect((await call('/offers', 'POST', OFFER)).status).toBe(409);
  });

  it('makes the Instagram rule from the offer wording, and sends one person the offer once', async () => {
    const { ruleId } = await liveOffer();
    const rule = (await call('/rules')).json.rules.find((r: { id: number }) => r.id === ruleId);
    expect(rule).toMatchObject({ button_text: 'Send me the guide', media_id: POST_ID, offer_status: 'active' });

    await postWebhook(commentPayload({ commentId: 'c1', fromId: FAN, text: 'guide pls', mediaId: POST_ID }));
    await postWebhook(commentPayload({ commentId: 'c2', fromId: FAN, text: 'GUIDE again', mediaId: POST_ID }));
    expect(dmCalls()).toHaveLength(1);
    expect(replyCalls()).toHaveLength(1);
    expect(await sentRow('c1')).toMatchObject({ dm_status: 'ok' });
    expect(await sentRow('c2')).toMatchObject({ dm_status: 'skipped', reply_status: null, error: expect.stringContaining('already got') });
  });

  it('a paused offer answers nothing and holds its queue; resumed, the queue goes out', async () => {
    const { id, ruleId } = await liveOffer();
    await call(`/offers/${String(id)}/status`, 'POST', { status: 'paused' });
    await postWebhook(commentPayload({ commentId: 'p1', fromId: FAN, text: 'guide', mediaId: POST_ID }));
    expect(await sentRow('p1')).toBeNull();

    await seedQueued({ commentId: 'q1', ruleId, commenterId: '9100000000000123', commentAt: NOW - 60 });
    await runMinutes(1);
    expect(await sentRow('q1')).toMatchObject({ dm_status: 'queued' });
    await call(`/offers/${String(id)}/status`, 'POST', { status: 'active' });
    await runMinutes(2);
    expect(await sentRow('q1')).toMatchObject({ dm_status: 'ok' });
  });

  it('an ended offer counts the comment, sends nothing, and stays ended', async () => {
    const { id } = await liveOffer();
    await call(`/offers/${String(id)}/status`, 'POST', { status: 'ended' });
    await postWebhook(commentPayload({ commentId: 'e1', fromId: FAN, text: 'guide', mediaId: POST_ID }));
    expect(dmCalls()).toHaveLength(0);
    expect(await sentRow('e1')).toMatchObject({ dm_status: 'skipped', error: expect.stringContaining('ended') });
    expect((await call(`/offers/${String(id)}/status`, 'POST', { status: 'active' })).status).toBe(409);
  });

  it("keeps a live offer's wording until an edit carries the creator's OK, then updates its rules", async () => {
    const { id, ruleId } = await liveOffer();
    const wording = { instagram: { ...OFFER.wording.instagram, dm: 'New link https://creator-guides.org/v2' } };
    expect((await call(`/offers/${String(id)}`, 'PUT', { wording })).status).toBe(409);
    expect((await call(`/rules/${String(ruleId)}`, 'PUT', { label: 'x', keywords: ['guide'], dm_text: 'sneaky' })).status).toBe(409);
    const ok = await call(`/offers/${String(id)}`, 'PUT', { wording, approved: true, approval_note: 'the creator: use v2' });
    expect(ok.json.offer).toMatchObject({ approval: 'approved', approved_note: 'the creator: use v2' });
    const rule = (await call('/rules')).json.rules.find((r: { id: number }) => r.id === ruleId);
    expect(rule.dm_text).toBe('New link https://creator-guides.org/v2');
  });

  it('attaches X and YouTube posts as legs, once each', async () => {
    await seedAccount();
    const made = await call('/offers', 'POST', { ...OFFER, wording: { ...OFFER.wording, x: { dm: 'here: https://creator-guides.org/guide' } } });
    const id = String(made.json.offer.id);
    expect((await call(`/offers/${id}/attach`, 'POST', { platform: 'x', post_id: '1990' })).status).toBe(201);
    expect((await call(`/offers/${id}/attach`, 'POST', { platform: 'x', post_id: '1990' })).status).toBe(409);
    expect((await call(`/offers/${id}/attach`, 'POST', { platform: 'youtube', post_id: 'abc' })).status).toBe(409); // no YouTube wording
    expect((await call(`/offers/${id}`)).json.offer.legs.x_youtube).toHaveLength(1);
  });

  it('pauses an offer whose link is gone', async () => {
    const { id } = await liveOffer();
    const gone = (async () => new Response('', { status: 404 })) as unknown as typeof fetch;
    const paused = await checkOfferLinks(env.DB, NOW + 10, new Subrequests(), gone);
    expect(paused.map((o) => o.id)).toEqual([id]);
    expect((await call(`/offers/${String(id)}`)).json.offer).toMatchObject({ status: 'paused', status_note: expect.stringContaining('daily check') });
  });
});

describe('contacts', () => {
  it('records the person and what they did, and reports counts only', async () => {
    const { id, ruleId } = await liveOffer();
    await postWebhook(commentPayload({ commentId: 'c1', fromId: FAN, username: 'fan_one', text: 'guide', mediaId: POST_ID }));
    await postWebhook({
      object: 'instagram',
      entry: [{ id: IG_USER, time: 1, messaging: [{ sender: { id: FAN }, recipient: { id: IG_USER }, timestamp: 1, postback: { mid: 'mid.1', title: 'x', payload: `reveal:${String(ruleId)}` } }] }],
    });
    await runMinutes(1);
    const contact = await env.DB.prepare('SELECT * FROM contacts').first<Record<string, unknown>>();
    expect(contact).toMatchObject({ platform: 'instagram', platform_user_id: FAN, handle: 'fan_one' });
    const kinds = (await env.DB.prepare('SELECT kind, offer_id FROM contact_events ORDER BY kind').all()).results;
    expect(kinds).toEqual([{ kind: 'commented', offer_id: id }, { kind: 'sent', offer_id: id }, { kind: 'tapped', offer_id: id }]);

    const summary = await call('/contacts/summary');
    expect(summary.json.platforms).toEqual([{ platform: 'instagram', contacts: 1, stopped: 0, emails: 0 }]);
    expect(summary.text).not.toContain('fan_one');
    expect(summary.text).not.toContain(FAN);

    // A second sync adds nothing.
    await syncInstagramContacts(env.DB);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM contact_events').first<{ n: number }>())!.n).toBe(3);
  });

  it('stops sending to someone who said stop', async () => {
    await liveOffer();
    await call('/contacts/stop', 'POST', { platform: 'instagram', platform_user_id: FAN });
    await postWebhook(commentPayload({ commentId: 's1', fromId: FAN, text: 'guide', mediaId: POST_ID }));
    expect(dmCalls()).toHaveLength(0);
    expect(await sentRow('s1')).toMatchObject({ dm_status: 'skipped' });
  });

  it('exports consented emails for Substack, and forgets a person everywhere on request', async () => {
    const { id } = await liveOffer();
    await postWebhook(commentPayload({ commentId: 'c1', fromId: FAN, username: 'fan_one', text: 'guide', mediaId: POST_ID }));
    await runMinutes(1);
    await recordEmail(env.DB, { platform: 'instagram', platform_user_id: FAN, email: ['Fan', 'Example.com'].join('@'), consent_text: 'Yes, email me', offer_id: id, ref: 'email:1', at: NOW });
    await env.DB.prepare("INSERT INTO contacts (platform, platform_user_id, first_seen_at, last_seen_at, email) VALUES ('x', 'x-1', 1, 1, 'fan' || '@' || 'example.com')").run();
    await env.DB.prepare("INSERT INTO contacts (platform, platform_user_id, first_seen_at, last_seen_at, email) VALUES ('x', 'x-2', 1, 1, 'noconsent' || '@' || 'example.com')").run();

    const csv = await call('/contacts/export.csv');
    expect(csv.text).toBe(`email,name\n${['fan', 'example.com'].join('@')},\n`);

    const del = await call('/contacts/delete', 'POST', { email: ['fan', 'example.com'].join('@') });
    expect(del.json.deleted_contacts).toBe(2);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM contacts WHERE email = 'fan' || '@' || 'example.com'").first<{ n: number }>())!.n).toBe(0);
    expect(await sentRow('c1')).toMatchObject({ commenter_id: null, username: null });
  });
});
