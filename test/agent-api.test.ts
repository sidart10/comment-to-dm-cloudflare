import { describe, expect, it } from 'vitest';
import { IG_USER, seedAccount } from './support/seed.ts';
import { request } from './support/worker.ts';

const TOKEN = 'agent-token-'.padEnd(40, 'x');
const env = { AGENT_API_TOKEN: TOKEN };
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

async function call(path: string, method = 'GET', body?: unknown) {
  const res = await request(`/api/agent${path}`, { method, headers: auth, body: body ? JSON.stringify(body) : undefined, env });
  return { status: res.status, json: JSON.parse(res.text) as Record<string, any> };
}

describe('/api/agent', () => {
  it('answers 404 when AGENT_API_TOKEN is not set', async () => {
    const res = await request('/api/agent/rules', { headers: auth, env: { AGENT_API_TOKEN: '' } });
    expect(res.status).toBe(404);
  });

  it('refuses a missing or wrong token', async () => {
    expect((await request('/api/agent/rules', { env })).status).toBe(401);
    expect((await request('/api/agent/rules', { headers: { Authorization: 'Bearer nope' }, env })).status).toBe(401);
  });

  it('creates a rule through the admin form checks, tests it, pauses and deletes it', async () => {
    await seedAccount({});
    const made = await call('/rules', 'POST', {
      label: 'Guide test',
      keywords: ['guide'],
      dm_text: 'Hey {username}! Here is the guide https://creator-guides.org/guide',
      public_replies: ['Check your DMs', 'Sent!'],
    });
    expect(made.json.error ?? null).toBeNull();
    expect(made.status).toBe(201);
    const id = made.json.rule.id as number;
    expect(made.json.rule.ig_user_id).toBe(IG_USER);

    const hit = await call('/test', 'POST', { text: 'can I get the GUIDE pls' });
    expect(hit.json.match?.rule_id).toBe(id);
    expect((await call('/test', 'POST', { text: 'nice video' })).json.match).toBeNull();

    const paused = await call(`/rules/${String(id)}/active`, 'POST', { active: false });
    expect(paused.json.rule.active).toBe(0);
    expect((await call('/test', 'POST', { text: 'guide' })).json.match).toBeNull();

    expect((await call(`/rules/${String(id)}`, 'DELETE')).status).toBe(200);
    expect((await call('/rules')).json.rules).toHaveLength(0);
  });

  it('returns the form error for a rule the admin page would refuse', async () => {
    await seedAccount({});
    const bad = await call('/rules', 'POST', { label: 'No keywords', dm_text: 'hi' });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/keyword/i);
  });
});
