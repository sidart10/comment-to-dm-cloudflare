import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { setRuleButton } from '../src/db.ts';
import { meta } from './support/meta.ts';
import { IG_USER, seedAccount, seedRule, sentRow } from './support/seed.ts';
import { commentPayload, postWebhook, runMinutes } from './support/worker.ts';
import { request } from './support/worker.ts';

const dmCalls = () => meta.callsTo('POST', '/:id/messages');

function tapPayload(ruleId: number, mid = 'mid.tap.1', sender = '9100000000000007') {
  return {
    object: 'instagram',
    entry: [{ id: IG_USER, time: 1, messaging: [{ sender: { id: sender }, recipient: { id: IG_USER }, timestamp: 1, postback: { mid, title: 'Send me the guide', payload: `reveal:${String(ruleId)}` } }] }],
  };
}

describe('button-first DMs', () => {
  it('sends the opener with a button, then the link once on the tap', async () => {
    await seedAccount();
    const ruleId = await seedRule({ keywords: ['guide'], dmText: 'Here you go {username} https://creator-guides.org', publicReply: null });
    await setRuleButton(env.DB, ruleId, 'Send me the guide', 'Hey {username}! Tap below and I will send it.');

    await postWebhook(commentPayload({ commentId: '17900000000000042', fromId: '9100000000000007', text: 'guide' }));
    expect(dmCalls()[0]?.body).toEqual({
      recipient: { comment_id: '17900000000000042' },
      message: { attachment: { type: 'template', payload: { template_type: 'button', text: expect.stringContaining('Tap below'), buttons: [{ type: 'postback', title: 'Send me the guide', payload: `reveal:${String(ruleId)}` }] } } },
    });
    expect(await sentRow('17900000000000042')).toMatchObject({ dm_status: 'ok' });

    await postWebhook(tapPayload(ruleId));
    await postWebhook(tapPayload(ruleId)); // Meta redelivers: no second link
    const reveals = dmCalls().filter((c) => (c.body as any).recipient?.id);
    expect(reveals).toHaveLength(1);
    expect(reveals[0]?.body).toMatchObject({ recipient: { id: '9100000000000007' }, message: { text: expect.stringContaining('https://creator-guides.org') } });
    const tap = await env.DB.prepare('SELECT * FROM taps').first<Record<string, unknown>>();
    expect(tap).toMatchObject({ rule_id: ruleId, sender_id: '9100000000000007', reveal_status: 'ok' });
  });

  it('sends nothing on a tap for a paused rule', async () => {
    await seedAccount();
    const ruleId = await seedRule({ keywords: ['guide'] });
    await env.DB.prepare('UPDATE rules SET active = 0 WHERE id = ?').bind(ruleId).run();
    await postWebhook(tapPayload(ruleId, 'mid.tap.2'));
    expect(dmCalls()).toHaveLength(0);
    expect(await env.DB.prepare('SELECT reveal_status FROM taps').first()).toMatchObject({ reveal_status: 'skipped' });
  });

  it('sends the link once per person, even if they tap again', async () => {
    await seedAccount();
    const ruleId = await seedRule({ keywords: ['guide'], dmText: 'Link https://creator-guides.org', publicReply: null });
    await setRuleButton(env.DB, ruleId, 'Send me the guide', 'Tap below.');
    await postWebhook(tapPayload(ruleId, 'mid.a'));
    await postWebhook(tapPayload(ruleId, 'mid.b'));
    expect(dmCalls().filter((c) => (c.body as any).recipient?.id)).toHaveLength(1);
    const rows = await env.DB.prepare('SELECT reveal_status FROM taps ORDER BY id').all();
    expect(rows.results.map((r: any) => r.reveal_status)).toEqual(['ok', 'duplicate']);
  });

  it('retries a reveal Instagram turned down for now, from the minute cron', async () => {
    await seedAccount();
    const ruleId = await seedRule({ keywords: ['guide'], dmText: 'Link https://creator-guides.org', publicReply: null });
    await setRuleButton(env.DB, ruleId, 'Send me the guide', 'Tap below.');
    meta.on('POST', '/:id/messages', { status: 400, json: { error: { message: 'rate', type: 'IGApiException', code: 4 } } });
    await postWebhook(tapPayload(ruleId, 'mid.r'));
    expect(await env.DB.prepare('SELECT reveal_status FROM taps').first()).toMatchObject({ reveal_status: 'retry' });
    meta.on('POST', '/:id/messages', { json: { recipient_id: '1', message_id: 'm2' } });
    await runMinutes(3);
    expect(await env.DB.prepare('SELECT reveal_status FROM taps').first()).toMatchObject({ reveal_status: 'ok' });
  });

  it('keeps the promise to people the opener reached after the rule is paused', async () => {
    await seedAccount();
    const ruleId = await seedRule({ keywords: ['guide'], dmText: 'Link https://creator-guides.org', publicReply: null });
    await setRuleButton(env.DB, ruleId, 'Send me the guide', 'Tap below.');
    await postWebhook(commentPayload({ commentId: '17900000000000099', fromId: '9100000000000007', text: 'guide' }));
    await env.DB.prepare('UPDATE rules SET active = 0 WHERE id = ?').bind(ruleId).run();
    await postWebhook(tapPayload(ruleId, 'mid.p'));
    expect(await env.DB.prepare('SELECT reveal_status FROM taps').first()).toMatchObject({ reveal_status: 'ok' });
  });
});

describe('agent API button fields', () => {
  const TOKEN = 'agent-token-'.padEnd(40, 'x');
  const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
  const call = async (path: string, method: string, body?: unknown) =>
    JSON.parse((await request(`/api/agent${path}`, { method, headers: auth, body: body ? JSON.stringify(body) : undefined, env: { AGENT_API_TOKEN: TOKEN } })).text);
  const base = { label: 'Guide', keywords: ['guide'], dm_text: 'Here https://creator-guides.org/g' };

  it('creates a rule with its button in one go, keeps it on an update that leaves it out, clears it on request', async () => {
    await seedAccount({});
    const made = await call('/rules', 'POST', { ...base, button_text: 'Send me the guide', opener_text: 'Tap below' });
    expect(made.rule).toMatchObject({ button_text: 'Send me the guide', opener_text: 'Tap below' });
    const kept = await call(`/rules/${String(made.rule.id)}`, 'PUT', { ...base, label: 'Guide v2' });
    expect(kept.rule).toMatchObject({ label: 'Guide v2', button_text: 'Send me the guide' });
    const cleared = await call(`/rules/${String(made.rule.id)}`, 'PUT', { ...base, clear_button: true });
    expect(cleared.rule).toMatchObject({ button_text: null, opener_text: null });
  });
});

