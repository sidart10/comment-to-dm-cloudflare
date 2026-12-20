/**
 * A small JSON API so the creator's content agent can manage rules without the admin
 * pages. Off unless AGENT_API_TOKEN is set; every call needs
 * `Authorization: Bearer <AGENT_API_TOKEN>`. Rule bodies use the admin form's
 * field names and go through the same readRuleFields checks, so the API can
 * never save a rule the form would refuse.
 */
import { Hono } from 'hono';
import { decryptAesGcm, nowSeconds, timingSafeEqualString } from '../crypto.ts';
import { listMediaComments, subscribeCommentWebhooks } from '../meta.ts';
import {
  deleteRule,
  getRule,
  insertRule,
  listAccounts,
  listRules,
  recentTaps,
  setRuleButton,
  recentSent,
  recentWebhookEvents,
  toggleRule,
  updateRule,
} from '../db.ts';
import { chooseRule } from '../process.ts';
import type { Env } from '../types.ts';
import { readRuleFields, recentMediaOptions } from './admin.ts';
import { xStatus } from '../x/status.ts';
import {
  PLATFORMS,
  type Offer,
  type OfferStatus,
  type OfferWording,
  type Platform,
  approvalState,
  approveOffer,
  attachLeg,
  contactSummary,
  deletePerson,
  emailExportCsv,
  getOffer,
  insertOffer,
  legsFor,
  listOffers,
  readOfferFields,
  recordContactEventStatements,
  setLegActive,
  setOfferStatus,
  syncRulesStatements,
  updateOfferFields,
} from '../offers.ts';
import { youtubeStatus } from '../youtube/index.ts';
import { PIN_REMINDER, readYoutubeWording, youtubeWordingWarnings } from '../youtube/wording.ts';

export const agentRoutes = new Hono<{ Bindings: Env }>({ strict: false });

agentRoutes.use('*', async (c, next) => {
  const expected = (c.env.AGENT_API_TOKEN ?? '').trim();
  if (!expected) return c.json({ error: 'not found' }, 404);
  const header = c.req.header('Authorization') ?? '';
  const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!given || !timingSafeEqualString(given, expected)) return c.json({ error: 'unauthorized' }, 401);
  await next();
});

/** JSON body → the admin form's string record (booleans become '1'/'0', arrays become lines). */
function formFromJson(body: Record<string, unknown>): Record<string, string> {
  const form: Record<string, string> = {};
  for (const [k, v] of Object.entries(body)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) form[k] = v.map(String).join('\n');
    else if (typeof v === 'boolean') form[k] = v ? '1' : '0';
    else form[k] = String(v);
  }
  // public_replies: ["a","b"] → public_reply_text, public_reply_text_2, ...
  if (Array.isArray(body.public_replies)) {
    const replies = body.public_replies.map(String);
    delete form.public_replies;
    replies.forEach((r, i) => { form[i === 0 ? 'public_reply_text' : `public_reply_text_${String(i + 1)}`] = r; });
  }
  return form;
}

/** button_text + opener_text from a JSON body: both, or neither (a plain DM). */
function buttonFields(body: Record<string, unknown>): { error: string } | { button: string | null; opener: string | null } {
  const button = typeof body.button_text === 'string' ? body.button_text.trim() : '';
  const opener = typeof body.opener_text === 'string' ? body.opener_text.trim() : '';
  if (!button && !opener) return { button: null, opener: null };
  if (!button || !opener) return { error: 'A button DM needs both button_text and opener_text.' };
  if ([...button].length > 20) return { error: 'Instagram buttons hold at most 20 characters.' };
  if ([...opener].length > 640) return { error: 'The opener (shown with the button) holds at most 640 characters.' };
  return { button, opener };
}

async function defaultAccount(env: Env, form: Record<string, string>) {
  const accounts = await listAccounts(env.DB);
  if (!form.ig_user_id && accounts.length === 1) form.ig_user_id = accounts[0]!.ig_user_id;
  return accounts;
}

agentRoutes.get('/status', async (c) => {
  const accounts = await listAccounts(c.env.DB);
  return c.json({
    accounts: accounts.map((a) => ({
      ig_user_id: a.ig_user_id,
      username: a.username,
      active: a.active,
      needs_reconnect: a.needs_reconnect,
      token_expires_at: a.token_expires_at,
    })),
    rules: (await listRules(c.env.DB)).length,
    recent_sends: await recentSent(c.env.DB, 20),
    recent_taps: await recentTaps(c.env.DB, 20),
    recent_webhooks: (await recentWebhookEvents(c.env.DB, 10)).map((w) => ({
      received_at: w.received_at,
      status: w.status,
      error: w.error,
    })),
    x: await xStatus(c.env),
    youtube: await youtubeStatus(c.env, nowSeconds()),
  });
});

agentRoutes.get('/media', async (c) => c.json({ media: await recentMediaOptions(c.env) }));

// Read-only: the newest comments on one post, with whether the poll already handled each.
agentRoutes.get('/comments', async (c) => {
  const mediaId = c.req.query('media_id');
  if (!mediaId) return c.json({ error: 'media_id is required' }, 400);
  const account = (await listAccounts(c.env.DB)).find((a) => a.active === 1);
  if (!account) return c.json({ error: 'no connected account' }, 400);
  const token = await decryptAesGcm(c.env.TOKEN_ENCRYPTION_KEY, account.token_iv, account.access_token_enc);
  const comments = await listMediaComments(token, mediaId);
  return c.json({
    comments: comments.map((x) => ({ id: x.id, text: x.text, timestamp: x.timestamp, username: x.from?.username ?? null,
      self: x.from?.id === account.ig_user_id })),
  });
});

// Re-subscribes each account to comments and button taps (messaging_postbacks).
agentRoutes.post('/subscribe', async (c) => {
  const out = [];
  for (const account of await listAccounts(c.env.DB)) {
    if (account.active !== 1) continue;
    const token = await decryptAesGcm(c.env.TOKEN_ENCRYPTION_KEY, account.token_iv, account.access_token_enc);
    const res = await subscribeCommentWebhooks(account.ig_user_id, token);
    out.push({ ig_user_id: account.ig_user_id, ok: res.ok, status: res.status, body: res.body.slice(0, 300) });
  }
  return c.json({ results: out });
});

agentRoutes.get('/rules', async (c) => c.json({ rules: await listRules(c.env.DB) }));

agentRoutes.post('/rules', async (c) => {
  const body = await c.req.json<Record<string, unknown>>();
  const btn = buttonFields(body);
  if ('error' in btn) return c.json({ error: btn.error }, 400);
  delete body.button_text;
  delete body.opener_text;
  const form = formFromJson(body);
  const accounts = await defaultAccount(c.env, form);
  const fields = readRuleFields(form, accounts);
  if ('error' in fields) return c.json({ error: fields.error }, 400);
  // One insert, button included, so the rule is never live without it.
  const id = await insertRule(c.env.DB, { ...fields.row, button_text: btn.button, opener_text: btn.opener, created_at: nowSeconds() });
  return c.json({ ok: true, rule: await getRule(c.env.DB, id) }, 201);
});

agentRoutes.put('/rules/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const existing = await getRule(c.env.DB, id);
  if (!existing) return c.json({ error: 'no such rule' }, 404);
  // An offer's rule says what the offer says: change the offer, and its
  // rules follow. Pausing one (POST /rules/:id/active) is still fine.
  if (existing.offer_id != null) {
    return c.json({ error: `Rule ${String(id)} belongs to offer ${String(existing.offer_id)}: edit the offer's wording instead.` }, 409);
  }
  const body = await c.req.json<Record<string, unknown>>();
  // The button changes only when the body says so: button fields set it,
  // clear_button: true removes it, and leaving both out keeps what it was.
  const touchesButton = 'button_text' in body || 'opener_text' in body || body.clear_button === true;
  const btn = body.clear_button === true ? { button: null, opener: null } : buttonFields(body);
  if ('error' in btn) return c.json({ error: btn.error }, 400);
  delete body.button_text;
  delete body.opener_text;
  delete body.clear_button;
  const form = formFromJson(body);
  const accounts = await defaultAccount(c.env, form);
  const fields = readRuleFields(form, accounts);
  if ('error' in fields) return c.json({ error: fields.error }, 400);
  await updateRule(c.env.DB, id, fields.row);
  if (touchesButton) await setRuleButton(c.env.DB, id, btn.button, btn.opener);
  return c.json({ ok: true, rule: await getRule(c.env.DB, id) });
});

agentRoutes.post('/rules/:id/active', async (c) => {
  const id = Number(c.req.param('id'));
  const rule = await getRule(c.env.DB, id);
  if (!rule) return c.json({ error: 'no such rule' }, 404);
  const { active } = await c.req.json<{ active: boolean }>();
  if (Boolean(rule.active) !== Boolean(active)) await toggleRule(c.env.DB, id);
  return c.json({ ok: true, rule: await getRule(c.env.DB, id) });
});

agentRoutes.delete('/rules/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (!(await getRule(c.env.DB, id))) return c.json({ error: 'no such rule' }, 404);
  await deleteRule(c.env.DB, id);
  return c.json({ ok: true });
});

/** Dry run: which rule a comment would fire. Sends nothing. */
agentRoutes.post('/test', async (c) => {
  const body = await c.req.json<{ text: string; media_id?: string; ig_user_id?: string }>();
  const accounts = await listAccounts(c.env.DB);
  const ig = body.ig_user_id ?? (accounts.length === 1 ? accounts[0]!.ig_user_id : '');
  const { match, also, excluded } = await chooseRule(c.env.DB, ig, body.text ?? '', body.media_id || undefined);
  return c.json({
    match: match ? { rule_id: match.rule.id, label: match.rule.label, keyword: match.keyword ?? null } : null,
    also: also.map((m) => ({ rule_id: m.rule.id, label: m.rule.label })),
    excluded: excluded.map((e) => ({ rule_id: e.rule.id, label: e.rule.label, exclusion: e.exclusion })),
  });
});

// ---------- DM offers (content-agent #34) and contacts (#33) ----------

async function offerView(env: Env, o: Offer) {
  return { ...o, keywords: JSON.parse(o.keywords) as string[], wording: JSON.parse(o.wording) as OfferWording,
    approval: await approvalState(o), legs: await legsFor(env.DB, o.id) };
}

agentRoutes.get('/offers', async (c) =>
  c.json({ offers: await Promise.all((await listOffers(c.env.DB)).map((o) => offerView(c.env, o))) }));

agentRoutes.get('/offers/:id', async (c) => {
  const o = await getOffer(c.env.DB, Number(c.req.param('id')));
  return o ? c.json({ offer: await offerView(c.env, o) }) : c.json({ error: 'no such offer' }, 404);
});

// A new offer starts paused and unapproved; nothing is sent until it's approved and switched on.
agentRoutes.post('/offers', async (c) => {
  const read = readOfferFields(await c.req.json<Record<string, unknown>>(), false);
  if ('error' in read) return c.json({ error: read.error }, 400);
  const f = read.fields as Required<Pick<Offer, 'slug' | 'label' | 'link' | 'keywords'>> & Partial<Offer>;
  const live = await c.env.DB.prepare("SELECT id FROM offers WHERE slug = ? AND status != 'ended'").bind(f.slug).first<{ id: number }>();
  if (live) return c.json({ error: `${f.slug} already has offer ${String(live.id)}. One offer per video; end it first or add keywords to it.` }, 409);
  const id = await insertOffer(c.env.DB, f, nowSeconds());
  return c.json({ ok: true, offer: await offerView(c.env, (await getOffer(c.env.DB, id))!) }, 201);
});

/**
 * Changing what people are promised or sent on a live, approved offer needs
 * the creator's OK in the same call (approved: true and approval_note): until then
 * the old wording keeps running. A paused or unapproved offer takes edits
 * freely and needs approving before it goes on.
 */
agentRoutes.put('/offers/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const o = await getOffer(c.env.DB, id);
  if (!o) return c.json({ error: 'no such offer' }, 404);
  if (o.status === 'ended') return c.json({ error: 'This offer has ended; ended is final.' }, 409);
  const body = await c.req.json<Record<string, unknown>>();
  if ('slug' in body) return c.json({ error: "An offer's video (slug) can't change." }, 400);
  const read = readOfferFields(body, true);
  if ('error' in read) return c.json({ error: read.error }, 400);
  const next = { ...o, ...read.fields } as Offer;
  const changesContent =
    JSON.stringify([next.link, next.keywords, next.wording, next.ask_email, next.email_prompt]) !==
      JSON.stringify([o.link, o.keywords, o.wording, o.ask_email, o.email_prompt]);
  const approved = body.approved === true;
  const note = typeof body.approval_note === 'string' ? body.approval_note.trim() : '';
  if (changesContent && o.status === 'active' && !approved) {
    return c.json({ error: "This offer is live. Changing its link, keywords or wording needs the creator's OK: send approved: true with approval_note in his words. The old wording keeps running until then." }, 409);
  }
  if (approved && !note) return c.json({ error: "approved: true needs approval_note, the creator's OK in his words." }, 400);
  const now = nowSeconds();
  await updateOfferFields(c.env.DB, id, read.fields, now);
  let saved = (await getOffer(c.env.DB, id))!;
  if (approved) {
    await approveOffer(c.env.DB, saved, note, now);
    saved = (await getOffer(c.env.DB, id))!;
  }
  // Rules always carry the offer's current Instagram wording; on a live offer
  // that is only ever approved wording, by the check above.
  const sync = syncRulesStatements(c.env.DB, saved);
  if (sync.length) await c.env.DB.batch(sync);
  return c.json({ ok: true, offer: await offerView(c.env, saved) });
});

agentRoutes.post('/offers/:id/approve', async (c) => {
  const o = await getOffer(c.env.DB, Number(c.req.param('id')));
  if (!o) return c.json({ error: 'no such offer' }, 404);
  const { note } = await c.req.json<{ note?: string }>();
  if (!note?.trim()) return c.json({ error: "note is required: the creator's OK in his words." }, 400);
  await approveOffer(c.env.DB, o, note.trim(), nowSeconds());
  return c.json({ ok: true, offer: await offerView(c.env, (await getOffer(c.env.DB, o.id))!) });
});

// Pause and resume freely; active needs the current content approved; ended is final.
agentRoutes.post('/offers/:id/status', async (c) => {
  const o = await getOffer(c.env.DB, Number(c.req.param('id')));
  if (!o) return c.json({ error: 'no such offer' }, 404);
  const { status, note } = await c.req.json<{ status: OfferStatus; note?: string }>();
  if (!['active', 'paused', 'ended'].includes(status)) return c.json({ error: 'status is active, paused or ended.' }, 400);
  if (o.status === 'ended') return c.json({ error: 'This offer has ended; ended is final.' }, 409);
  if (status === 'active') {
    const state = await approvalState(o);
    if (state !== 'approved') return c.json({ error: `Can't switch on: the offer's content is ${state}. Approve it with the creator's OK first.` }, 409);
    if (o.ends_at != null && o.ends_at <= nowSeconds()) return c.json({ error: 'Its end date has passed.' }, 409);
  }
  await setOfferStatus(c.env.DB, o.id, status, note?.trim() || null, nowSeconds());
  return c.json({ ok: true, offer: await offerView(c.env, (await getOffer(c.env.DB, o.id))!) });
});

/**
 * Attaches a post to the offer as each one goes live; no new OK is needed,
 * since the wording was approved for every platform up front. On Instagram
 * this makes the rule from the offer's wording.
 */
agentRoutes.post('/offers/:id/attach', async (c) => {
  const o = await getOffer(c.env.DB, Number(c.req.param('id')));
  if (!o) return c.json({ error: 'no such offer' }, 404);
  if (o.status === 'ended') return c.json({ error: 'This offer has ended.' }, 409);
  const body = await c.req.json<{ platform: Platform; post_id: string }>();
  const postId = String(body.post_id ?? '').trim();
  if (!PLATFORMS.includes(body.platform) || !postId) return c.json({ error: 'platform (instagram, x, youtube) and post_id are required.' }, 400);
  const wording = JSON.parse(o.wording) as OfferWording;
  if (!wording[body.platform]) return c.json({ error: `The offer has no ${body.platform} wording yet; add it (with the creator's OK) first.` }, 409);
  if (body.platform !== 'instagram') {
    const legId = await attachLeg(c.env.DB, o.id, body.platform, postId, nowSeconds());
    if (legId === null) return c.json({ error: `That ${body.platform} post already has an offer.` }, 409);
    const yt = body.platform === 'youtube' ? readYoutubeWording(o.wording) : null;
    const warnings = yt ? youtubeWordingWarnings(yt, o.link, null) : [];
    return c.json({ ok: true, leg_id: legId, offer: await offerView(c.env, o), ...(body.platform === 'youtube' ? { warnings, pin_reminder: PIN_REMINDER } : {}) }, 201);
  }
  const taken = await c.env.DB.prepare('SELECT id FROM rules WHERE offer_id = ? AND media_id = ?').bind(o.id, postId).first<{ id: number }>();
  if (taken) return c.json({ error: `That post is already attached (rule ${String(taken.id)}).` }, 409);
  const ig = wording.instagram!;
  const form = formFromJson({ label: o.label, keywords: JSON.parse(o.keywords) as string[], match_mode: 'word', media_id: postId,
    dm_text: ig.dm, public_replies: ig.replies ?? [] });
  const accounts = await defaultAccount(c.env, form);
  const fields = readRuleFields(form, accounts);
  if ('error' in fields) return c.json({ error: fields.error }, 400);
  const ruleId = await insertRule(c.env.DB, { ...fields.row, button_text: ig.button?.trim() || null, opener_text: ig.opener?.trim() || null,
    offer_id: o.id, created_at: nowSeconds() });
  return c.json({ ok: true, rule_id: ruleId, offer: await offerView(c.env, o) }, 201);
});

// One platform's leg on or off (Instagram legs are rules: POST /rules/:id/active).
agentRoutes.post('/offers/:id/legs/:legId/active', async (c) => {
  const leg = await c.env.DB.prepare('SELECT id FROM offer_legs WHERE id = ? AND offer_id = ?')
    .bind(Number(c.req.param('legId')), Number(c.req.param('id'))).first();
  if (!leg) return c.json({ error: 'no such leg on this offer' }, 404);
  const { active } = await c.req.json<{ active: boolean }>();
  await setLegActive(c.env.DB, Number(c.req.param('legId')), Boolean(active));
  return c.json({ ok: true });
});

// Counts only; nothing here names a person.
agentRoutes.get('/contacts/summary', async (c) => c.json(await contactSummary(c.env.DB)));

// Substack import file: consented emails only. the creator uploads it himself.
agentRoutes.get('/contacts/export.csv', async (c) =>
  c.body(await emailExportCsv(c.env.DB), 200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store' }));

function personFrom(body: Record<string, unknown>): { platform: Platform; platform_user_id: string } | { email: string } | null {
  if (typeof body.email === 'string' && body.email.includes('@')) return { email: body.email.trim() };
  const platform = body.platform as Platform;
  const id = typeof body.platform_user_id === 'string' ? body.platform_user_id.trim() : '';
  return PLATFORMS.includes(platform) && id ? { platform, platform_user_id: id } : null;
}

// "Stop": nothing more to this person on this platform, for any offer.
agentRoutes.post('/contacts/stop', async (c) => {
  const who = personFrom(await c.req.json<Record<string, unknown>>());
  if (!who || 'email' in who) return c.json({ error: 'platform and platform_user_id are required.' }, 400);
  const now = nowSeconds();
  await c.env.DB.batch(recordContactEventStatements(c.env.DB, { ...who, offer_id: null, kind: 'stopped', ref: `stop:${who.platform_user_id}:${String(now)}`, at: now }));
  return c.json({ ok: true });
});

// "Delete me": the person on every platform, and from the export.
agentRoutes.post('/contacts/delete', async (c) => {
  const who = personFrom(await c.req.json<Record<string, unknown>>());
  if (!who) return c.json({ error: 'email, or platform and platform_user_id, is required.' }, 400);
  return c.json({ ok: true, deleted_contacts: await deletePerson(c.env.DB, who) });
});
