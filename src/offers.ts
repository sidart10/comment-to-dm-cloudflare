/**
 * DM offers across platforms and the one contact record (content-agent
 * issues #33, #34, #57).
 *
 * An offer is one video's promise: link, keywords, every platform's wording,
 * and the creator's approval as a fingerprint of that content. A leg attaches it to a
 * post: an Instagram rule with offer_id set, or an offer_legs row for X and
 * YouTube. Offer status gates every leg at once; a leg's own active flag
 * pauses one platform.
 *
 * Contacts are one person on one platform, with dated events per offer.
 * Instagram's are derived from `sent` and `taps` by the minute cron, so the
 * live send path doesn't change; X and YouTube write theirs directly with
 * recordContactEvent. Comment text is never stored.
 */
import { serializePublicReplies } from './replies.ts';
import type { Subrequests } from './subrequests.ts';
import { xWordingProblem } from './x/wording.ts';
import { youtubeWordingProblem } from './youtube/wording.ts';

export type OfferStatus = 'active' | 'paused' | 'ended';
export type Platform = 'instagram' | 'x' | 'youtube';
export const PLATFORMS: readonly Platform[] = ['instagram', 'x', 'youtube'];

export type InstagramWording = { opener: string; button: string; dm: string; replies: string[] };
export type OfferWording = { instagram?: InstagramWording; x?: Record<string, unknown>; youtube?: Record<string, unknown> };

export type Offer = {
  id: number;
  slug: string;
  label: string;
  link: string;
  keywords: string;
  wording: string;
  status: OfferStatus;
  status_note: string | null;
  ends_at: number | null;
  ask_email: number;
  email_prompt: string | null;
  approved_fingerprint: string | null;
  approved_at: number | null;
  approved_note: string | null;
  link_checked_at: number | null;
  link_status: string | null;
  created_at: number;
  updated_at: number;
};

export type OfferLeg = { id: number; offer_id: number; platform: 'x' | 'youtube'; post_id: string; active: number; created_at: number };

export type ContactEventKind = 'commented' | 'sent' | 'tapped' | 'stopped' | 'email_given';

export const MIN_KEYWORD_LENGTH = 3;
export const YOUTUBE_RETENTION_SECONDS = 30 * 24 * 3600;
const LINK_CHECK_EVERY_SECONDS = 23 * 3600;

// ---------- offers ----------

export async function getOffer(db: D1Database, id: number): Promise<Offer | null> {
  return await db.prepare('SELECT * FROM offers WHERE id = ?').bind(id).first<Offer>();
}

export async function listOffers(db: D1Database): Promise<Offer[]> {
  const { results } = await db.prepare('SELECT * FROM offers ORDER BY id DESC').all<Offer>();
  return results ?? [];
}

export async function legsFor(db: D1Database, offerId: number) {
  const [legs, rules] = await db.batch([
    db.prepare('SELECT * FROM offer_legs WHERE offer_id = ? ORDER BY id').bind(offerId),
    db.prepare('SELECT id, media_id, active FROM rules WHERE offer_id = ? ORDER BY id').bind(offerId),
  ]);
  return {
    x_youtube: (legs!.results ?? []) as OfferLeg[],
    instagram: (rules!.results ?? []) as { id: number; media_id: string | null; active: number }[],
  };
}

/** What the creator approves: everything that changes what a person is promised or sent. Post ids are not in it. */
export function approvedContent(o: Pick<Offer, 'link' | 'keywords' | 'wording' | 'ask_email' | 'email_prompt'>) {
  return {
    link: o.link,
    keywords: JSON.parse(o.keywords) as string[],
    wording: JSON.parse(o.wording) as OfferWording,
    ask_email: o.ask_email === 1,
    email_prompt: o.email_prompt ?? null,
  };
}

/** Canonical JSON (sorted keys) so the same content always hashes the same. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

export async function fingerprint(o: Parameters<typeof approvedContent>[0]): Promise<string> {
  const bytes = new TextEncoder().encode(canonical(approvedContent(o)));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function approvalState(o: Offer): Promise<'approved' | 'stale' | 'unapproved'> {
  if (!o.approved_fingerprint) return 'unapproved';
  return (await fingerprint(o)) === o.approved_fingerprint ? 'approved' : 'stale';
}

/** Checks an offer body. Returns the cleaned fields or an error a person can act on. */
export function readOfferFields(body: Record<string, unknown>, partial: boolean) {
  const out: Partial<Pick<Offer, 'slug' | 'label' | 'link' | 'keywords' | 'wording' | 'ends_at' | 'ask_email' | 'email_prompt'>> = {};
  const str = (k: string) => (typeof body[k] === 'string' ? (body[k] as string).trim() : undefined);
  for (const k of ['slug', 'label', 'link'] as const) {
    const v = str(k);
    if (v === undefined) { if (!partial) return { error: `${k} is required.` }; continue; }
    if (!v) return { error: `${k} can't be empty.` };
    out[k] = v;
  }
  if (out.link !== undefined && !/^https:\/\/\S+$/.test(out.link)) return { error: 'The link must be a full https:// address.' };
  if ('keywords' in body) {
    if (!Array.isArray(body.keywords) || body.keywords.length === 0) return { error: 'keywords must be a non-empty list.' };
    const kws = body.keywords.map((k) => String(k).trim().toLowerCase());
    const short = kws.find((k) => [...k].length < MIN_KEYWORD_LENGTH);
    if (short !== undefined) return { error: `Keyword "${short}" is too short: at least ${String(MIN_KEYWORD_LENGTH)} letters, so ordinary comments don't fire it.` };
    out.keywords = JSON.stringify([...new Set(kws)]);
  } else if (!partial) return { error: 'keywords is required.' };
  if ('wording' in body) {
    const w = body.wording;
    if (!w || typeof w !== 'object' || Array.isArray(w)) return { error: 'wording must be an object keyed by platform.' };
    for (const k of Object.keys(w)) if (!PLATFORMS.includes(k as Platform)) return { error: `wording has an unknown platform "${k}".` };
    const ig = (w as OfferWording).instagram;
    if (ig) {
      const problem = instagramWordingProblem(ig);
      if (problem) return { error: problem };
    }
    if ('x' in w) {
      const problem = xWordingProblem((w as OfferWording).x);
      if (problem) return { error: problem };
    }
    if ((w as OfferWording).youtube !== undefined) {
      const problem = youtubeWordingProblem((w as OfferWording).youtube);
      if (problem) return { error: problem };
    }
    out.wording = JSON.stringify(w);
  }
  if ('ends_at' in body) {
    if (body.ends_at === null) out.ends_at = null;
    else if (typeof body.ends_at === 'number' && Number.isInteger(body.ends_at)) out.ends_at = body.ends_at;
    else return { error: 'ends_at must be unix seconds or null.' };
  }
  if ('ask_email' in body) out.ask_email = body.ask_email === true ? 1 : 0;
  if ('email_prompt' in body) out.email_prompt = str('email_prompt') || null;
  if (out.ask_email === 1 && !(out.email_prompt ?? (typeof body.email_prompt === 'string' ? body.email_prompt : ''))) {
    return { error: 'The email step needs email_prompt: the exact consent wording people agree to.' };
  }
  return { fields: out };
}

export function instagramWordingProblem(ig: Partial<InstagramWording>): string | null {
  if (typeof ig.dm !== 'string' || !ig.dm.trim()) return 'wording.instagram.dm (the message the tap sends) is required.';
  const button = typeof ig.button === 'string' ? ig.button.trim() : '';
  const opener = typeof ig.opener === 'string' ? ig.opener.trim() : '';
  if (!button !== !opener) return 'wording.instagram needs both opener and button, or neither.';
  if ([...button].length > 20) return 'Instagram buttons hold at most 20 characters.';
  if ([...opener].length > 640) return 'The opener holds at most 640 characters.';
  if (ig.replies !== undefined && (!Array.isArray(ig.replies) || ig.replies.some((r) => typeof r !== 'string'))) {
    return 'wording.instagram.replies must be a list of strings.';
  }
  return null;
}

export async function insertOffer(db: D1Database, f: Required<Pick<Offer, 'slug' | 'label' | 'link' | 'keywords'>> & Partial<Offer>, now: number) {
  const row = await db
    .prepare(
      `INSERT INTO offers (slug, label, link, keywords, wording, status, ends_at, ask_email, email_prompt, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'paused', ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(f.slug, f.label, f.link, f.keywords, f.wording ?? '{}', f.ends_at ?? null, f.ask_email ?? 0, f.email_prompt ?? null, now, now)
    .first<{ id: number }>();
  return row!.id;
}

export async function updateOfferFields(db: D1Database, id: number, f: Partial<Offer>, now: number) {
  const keys = Object.keys(f).filter((k) => ['label', 'link', 'keywords', 'wording', 'ends_at', 'ask_email', 'email_prompt'].includes(k));
  if (!keys.length) return;
  await db
    .prepare(`UPDATE offers SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .bind(...keys.map((k) => (f as Record<string, unknown>)[k] ?? null), now, id)
    .run();
}

export async function approveOffer(db: D1Database, o: Offer, note: string, now: number) {
  await db
    .prepare('UPDATE offers SET approved_fingerprint = ?, approved_at = ?, approved_note = ?, updated_at = ? WHERE id = ?')
    .bind(await fingerprint(o), now, note, now, o.id)
    .run();
}

export async function setOfferStatus(db: D1Database, id: number, status: OfferStatus, note: string | null, now: number) {
  await db.prepare("UPDATE offers SET status = ?, status_note = ?, updated_at = ? WHERE id = ? AND status != 'ended'")
    .bind(status, note, now, id).run();
}

/** The offer's Instagram wording copied onto every rule attached to it, so the live rules always say what was approved. */
export function syncRulesStatements(db: D1Database, o: Offer): D1PreparedStatement[] {
  const ig = (JSON.parse(o.wording) as OfferWording).instagram;
  if (!ig) return [];
  return [
    db.prepare(
      `UPDATE rules SET keywords = ?, dm_text = ?, public_reply_text = ?, button_text = ?, opener_text = ? WHERE offer_id = ?`,
    ).bind(o.keywords, ig.dm.trim(), serializePublicReplies(ig.replies ?? []), ig.button?.trim() || null, ig.opener?.trim() || null, o.id),
  ];
}

/** End dates reached become ended. Runs each minute; cheap. */
export async function expireOffers(db: D1Database, now: number) {
  await db.prepare(
    "UPDATE offers SET status = 'ended', status_note = 'end date reached', updated_at = ?1 WHERE status != 'ended' AND ends_at IS NOT NULL AND ends_at <= ?1",
  ).bind(now).run();
}

/**
 * Daily: every live offer's link must still open. A 404 or 410 pauses the
 * offer on every platform at once; anything else failing pauses it only when
 * the previous check failed too, so one bad minute at the host doesn't stop
 * an offer. Some hosts refuse HEAD, so a refused HEAD is tried as a GET.
 */
export async function checkOfferLinks(db: D1Database, now: number, subrequests: Subrequests, fetcher: typeof fetch = fetch) {
  const { results } = await db
    .prepare("SELECT * FROM offers WHERE status = 'active' AND (link_checked_at IS NULL OR link_checked_at < ?) LIMIT 5")
    .bind(now - LINK_CHECK_EVERY_SECONDS)
    .all<Offer>();
  const paused: Offer[] = [];
  for (const o of results ?? []) {
    if (!subrequests.take(3)) break;
    let status: number | null = null;
    try {
      let res = await fetcher(o.link, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(8000) });
      if (res.status === 405 || res.status === 403) res = await fetcher(o.link, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(8000) });
      status = res.status;
    } catch {
      status = null;
    }
    const ok = status !== null && status < 400;
    const gone = status === 404 || status === 410;
    const failingAgain = !ok && (o.link_status ?? '').startsWith('failing');
    const linkStatus = ok ? `ok ${String(status)}` : `failing ${status === null ? 'no answer' : String(status)}`;
    if (gone || failingAgain) {
      await db.prepare("UPDATE offers SET status = 'paused', status_note = ?, link_status = ?, link_checked_at = ?, updated_at = ? WHERE id = ?")
        .bind(`paused: the link failed its daily check (${linkStatus})`, linkStatus, now, now, o.id).run();
      paused.push(o);
    } else {
      await db.prepare('UPDATE offers SET link_status = ?, link_checked_at = ? WHERE id = ?').bind(linkStatus, now, o.id).run();
    }
  }
  return paused;
}

// ---------- legs ----------

export async function attachLeg(db: D1Database, offerId: number, platform: 'x' | 'youtube', postId: string, now: number) {
  const row = await db
    .prepare('INSERT INTO offer_legs (offer_id, platform, post_id, active, created_at) VALUES (?, ?, ?, 1, ?) ON CONFLICT(platform, post_id) DO NOTHING RETURNING id')
    .bind(offerId, platform, postId, now)
    .first<{ id: number }>();
  return row?.id ?? null;
}

export async function setLegActive(db: D1Database, legId: number, active: boolean) {
  await db.prepare('UPDATE offer_legs SET active = ? WHERE id = ?').bind(active ? 1 : 0, legId).run();
}

/** Live legs for one platform, with the offer's keywords and that platform's wording. For the X and YouTube pollers. */
export async function liveLegs(db: D1Database, platform: 'x' | 'youtube') {
  const { results } = await db
    .prepare(
      `SELECT l.id AS leg_id, l.post_id, o.id AS offer_id, o.keywords, o.link, o.wording, o.ask_email, o.email_prompt
       FROM offer_legs l JOIN offers o ON o.id = l.offer_id
       WHERE l.platform = ? AND l.active = 1 AND o.status = 'active'`,
    )
    .bind(platform)
    .all<{ leg_id: number; post_id: string; offer_id: number; keywords: string; link: string; wording: string; ask_email: number; email_prompt: string | null }>();
  return results ?? [];
}

// ---------- contacts ----------

/** Upserts the contact and records one event. For X and YouTube, which have no `sent` table to derive from. */
export function recordContactEventStatements(
  db: D1Database,
  e: { platform: Platform; platform_user_id: string; handle?: string | null; first_name?: string | null; offer_id: number | null; rule_id?: number | null; kind: ContactEventKind; ref: string; at: number },
): D1PreparedStatement[] {
  return [
    db.prepare(
      `INSERT INTO contacts (platform, platform_user_id, handle, first_name, first_seen_at, last_seen_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5)
       ON CONFLICT(platform, platform_user_id) DO UPDATE SET
         handle = COALESCE(excluded.handle, contacts.handle),
         first_name = COALESCE(excluded.first_name, contacts.first_name),
         last_seen_at = MAX(contacts.last_seen_at, excluded.last_seen_at)`,
    ).bind(e.platform, e.platform_user_id, e.handle ?? null, e.first_name ?? null, e.at),
    db.prepare(
      `INSERT OR IGNORE INTO contact_events (contact_id, offer_id, rule_id, platform, kind, ref, at)
       SELECT id, ?3, ?4, ?1, ?5, ?6, ?7 FROM contacts WHERE platform = ?1 AND platform_user_id = ?2`,
    ).bind(e.platform, e.platform_user_id, e.offer_id, e.rule_id ?? null, e.kind, e.ref, e.at),
    ...(e.kind === 'stopped'
      ? [db.prepare('UPDATE contacts SET stopped_at = COALESCE(stopped_at, ?) WHERE platform = ? AND platform_user_id = ?').bind(e.at, e.platform, e.platform_user_id)]
      : []),
  ];
}

/** Whether this person already got this offer (or said stop) on this platform. The X and YouTube legs check it before sending. */
export async function alreadyReached(db: D1Database, platform: Platform, platformUserId: string, offerId: number) {
  const row = await db
    .prepare(
      `SELECT c.stopped_at,
              EXISTS(SELECT 1 FROM contact_events e WHERE e.contact_id = c.id AND e.offer_id = ?3 AND e.kind = 'sent') AS sent
       FROM contacts c WHERE c.platform = ?1 AND c.platform_user_id = ?2`,
    )
    .bind(platform, platformUserId, offerId)
    .first<{ stopped_at: number | null; sent: number }>();
  return { stopped: row?.stopped_at != null, sent: row?.sent === 1 };
}

const SYNC_KEY = 'contacts_synced_at';
/** Rows change status after they're written (queued → ok), so each sync looks back a little past the last one. */
const SYNC_OVERLAP_SECONDS = 15 * 60;

/**
 * Instagram contacts and events from `sent` and `taps`, since the last sync.
 * One batch, so it costs one subrequest. Idempotent: events are unique on
 * (platform, kind, ref).
 */
export async function syncInstagramContacts(db: D1Database) {
  const last = Number((await db.prepare('SELECT value FROM system WHERE key = ?').bind(SYNC_KEY).first<{ value: string }>())?.value ?? 0);
  const since = Math.max(0, last - SYNC_OVERLAP_SECONDS);
  const offerOf = '(SELECT offer_id FROM rules WHERE rules.id = s.rule_id)';
  await db.batch([
    db.prepare(
      `INSERT INTO contacts (platform, platform_user_id, handle, first_seen_at, last_seen_at)
       SELECT 'instagram', s.commenter_id, MAX(s.username), MIN(COALESCE(s.comment_at, s.sent_at)), MAX(COALESCE(s.comment_at, s.sent_at))
       FROM sent s WHERE s.commenter_id IS NOT NULL AND s.rule_id IS NOT NULL AND s.sent_at >= ?1
       GROUP BY s.commenter_id
       ON CONFLICT(platform, platform_user_id) DO UPDATE SET
         handle = COALESCE(excluded.handle, contacts.handle),
         last_seen_at = MAX(contacts.last_seen_at, excluded.last_seen_at)
       WHERE excluded.last_seen_at > contacts.last_seen_at
          OR (contacts.handle IS NULL AND excluded.handle IS NOT NULL)`,
    ).bind(since),
    db.prepare(
      `INSERT OR IGNORE INTO contact_events (contact_id, offer_id, rule_id, platform, kind, ref, at)
       SELECT c.id, ${offerOf}, s.rule_id, 'instagram', 'commented', s.comment_id, COALESCE(s.comment_at, s.sent_at)
       FROM sent s JOIN contacts c ON c.platform = 'instagram' AND c.platform_user_id = s.commenter_id
       WHERE s.rule_id IS NOT NULL AND s.sent_at >= ?1`,
    ).bind(since),
    db.prepare(
      `INSERT OR IGNORE INTO contact_events (contact_id, offer_id, rule_id, platform, kind, ref, at)
       SELECT c.id, ${offerOf}, s.rule_id, 'instagram', 'sent', s.comment_id, s.sent_at
       FROM sent s JOIN contacts c ON c.platform = 'instagram' AND c.platform_user_id = s.commenter_id
       WHERE s.dm_status = 'ok' AND s.rule_id IS NOT NULL AND s.sent_at >= ?1`,
    ).bind(since),
    db.prepare(
      `INSERT INTO contacts (platform, platform_user_id, first_seen_at, last_seen_at)
       SELECT 'instagram', t.sender_id, MIN(t.tapped_at), MAX(t.tapped_at) FROM taps t
       WHERE t.tapped_at >= ?1 AND t.sender_id != 'deleted' GROUP BY t.sender_id
       ON CONFLICT(platform, platform_user_id) DO UPDATE SET last_seen_at = excluded.last_seen_at
       WHERE excluded.last_seen_at > contacts.last_seen_at`,
    ).bind(since),
    db.prepare(
      `INSERT OR IGNORE INTO contact_events (contact_id, offer_id, rule_id, platform, kind, ref, at)
       SELECT c.id, (SELECT offer_id FROM rules WHERE rules.id = t.rule_id), t.rule_id, 'instagram', 'tapped', COALESCE(t.mid, 'tap:' || t.id), t.tapped_at
       FROM taps t JOIN contacts c ON c.platform = 'instagram' AND c.platform_user_id = t.sender_id
       WHERE t.reveal_status = 'ok' AND t.tapped_at >= ?1`,
    ).bind(since),
    // The watermark is the newest row seen, not the clock, so a quiet minute writes nothing.
    db.prepare(
      `INSERT INTO system (key, value)
       SELECT ?1, CAST(MAX(COALESCE((SELECT MAX(sent_at) FROM sent), 0), COALESCE((SELECT MAX(tapped_at) FROM taps), 0)) AS TEXT)
       WHERE true
       ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE system.value != excluded.value`,
    ).bind(SYNC_KEY),
  ]);
}

/** YouTube API data may be kept 30 days unless refreshed; a contact not seen again in that time is removed. */
export async function purgeStaleContacts(db: D1Database, now: number) {
  const cutoff = now - YOUTUBE_RETENTION_SECONDS;
  await db.batch([
    db.prepare(`DELETE FROM contact_events WHERE contact_id IN (SELECT id FROM contacts WHERE platform = 'youtube' AND last_seen_at < ?)`).bind(cutoff),
    db.prepare(`DELETE FROM contacts WHERE platform = 'youtube' AND last_seen_at < ?`).bind(cutoff),
  ]);
}

/** Counts only: per platform and per offer. Nothing that names a person. */
export async function contactSummary(db: D1Database) {
  const [platforms, offers] = await db.batch([
    db.prepare(
      `SELECT platform, COUNT(*) AS contacts, COUNT(stopped_at) AS stopped, COUNT(email) AS emails FROM contacts GROUP BY platform`,
    ),
    db.prepare(
      `SELECT offer_id, platform, kind, COUNT(DISTINCT contact_id) AS people FROM contact_events WHERE offer_id IS NOT NULL GROUP BY offer_id, platform, kind`,
    ),
  ]);
  return { platforms: platforms!.results ?? [], offers: offers!.results ?? [] };
}

function csvCell(v: string | null): string {
  const s = v ?? '';
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Substack's import CSV: one row per email that agreed to the shown wording, never one that said stop. */
export async function emailExportCsv(db: D1Database): Promise<string> {
  const { results } = await db
    .prepare(
      `SELECT LOWER(email) AS email, MAX(first_name) AS name FROM contacts
       WHERE email IS NOT NULL AND email_consented_at IS NOT NULL AND email_consent_text IS NOT NULL
       GROUP BY LOWER(email)
       HAVING SUM(CASE WHEN stopped_at IS NOT NULL THEN 1 ELSE 0 END) = 0
       ORDER BY MIN(email_consented_at)`,
    )
    .all<{ email: string; name: string | null }>();
  return ['email,name', ...(results ?? []).map((r) => `${csvCell(r.email)},${csvCell(r.name)}`)].join('\n') + '\n';
}

/** Stores an email someone gave, with the exact wording they agreed to. For the email step, once it's built. */
export async function recordEmail(
  db: D1Database,
  e: { platform: Platform; platform_user_id: string; email: string; consent_text: string; offer_id: number; ref: string; at: number },
) {
  await db.batch([
    ...recordContactEventStatements(db, { platform: e.platform, platform_user_id: e.platform_user_id, offer_id: e.offer_id, kind: 'email_given', ref: e.ref, at: e.at }),
    db.prepare(
      'UPDATE contacts SET email = ?, email_consent_text = ?, email_consented_at = ?, email_offer_id = ? WHERE platform = ? AND platform_user_id = ?',
    ).bind(e.email.trim().toLowerCase(), e.consent_text, e.at, e.offer_id, e.platform, e.platform_user_id),
  ]);
}

/**
 * "Delete me": the contact, every contact sharing its email (the same person
 * on other platforms), their events, and the handles and ids Instagram's own
 * tables kept for them. Returns how many contacts went.
 */
export async function deletePerson(db: D1Database, who: { platform: Platform; platform_user_id: string } | { email: string }) {
  const { results } = await db
    .prepare(
      'email' in who
        ? 'SELECT id, platform, platform_user_id, email FROM contacts WHERE LOWER(email) = LOWER(?1)'
        : `SELECT id, platform, platform_user_id, email FROM contacts
           WHERE (platform = ?1 AND platform_user_id = ?2)
              OR (email IS NOT NULL AND LOWER(email) = (SELECT LOWER(email) FROM contacts WHERE platform = ?1 AND platform_user_id = ?2))`,
    )
    .bind(...('email' in who ? [who.email] : [who.platform, who.platform_user_id]))
    .all<{ id: number; platform: Platform; platform_user_id: string }>();
  const rows = results ?? [];
  const igIds = rows.filter((r) => r.platform === 'instagram').map((r) => r.platform_user_id);
  if (!('email' in who) && who.platform === 'instagram' && !igIds.includes(who.platform_user_id)) igIds.push(who.platform_user_id);
  const stmts: D1PreparedStatement[] = [];
  for (const r of rows) {
    stmts.push(db.prepare('DELETE FROM contact_events WHERE contact_id = ?').bind(r.id));
    stmts.push(db.prepare('DELETE FROM contacts WHERE id = ?').bind(r.id));
  }
  for (const id of igIds) {
    stmts.push(db.prepare('UPDATE sent SET commenter_id = NULL, username = NULL WHERE commenter_id = ?').bind(id));
    stmts.push(db.prepare("UPDATE taps SET sender_id = 'deleted' WHERE sender_id = ?").bind(id));
  }
  for (const r of rows.filter((x) => x.platform === 'x')) {
    stmts.push(db.prepare("UPDATE x_sends SET user_id = 'deleted', handle = NULL WHERE user_id = ?").bind(r.platform_user_id));
  }
  if (stmts.length) await db.batch(stmts);
  return rows.length;
}
