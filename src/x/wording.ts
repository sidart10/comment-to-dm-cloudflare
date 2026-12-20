/**
 * An offer's X wording: `{dm, replies?, dms_closed_reply?}`.
 *
 * - `dm`: the DM text with the link. `{username}` becomes their handle.
 * - `replies`: optional public replies under their post, rotated, sent only
 *   once the DM is confirmed. No links: X bills a post with a URL at $0.20.
 * - `dms_closed_reply`: optional public reply when X refuses the DM because
 *   their DMs are closed (or they're reachable only by encrypted Chat).
 *
 * X allows this app no buttons, so the DM carries the link directly (#63).
 */
import { cleanUsername } from '../placeholders.ts';

export type XWording = { dm: string; replies?: string[]; dms_closed_reply?: string };

/** X's DM text limit. */
export const DM_MAX = 10_000;
/** A post's limit; the replies are short anyway. */
export const REPLY_MAX = 280;

const LINK = /(https?:\/\/|www\.)\S+|\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|net|org|io|co|ai|dev|app|me|so|xyz|link|ly|gg|tv|us|uk)\b/i;

export function hasLink(text: string): boolean {
  return LINK.test(text);
}

export function xWordingProblem(w: unknown): string | null {
  if (!w || typeof w !== 'object' || Array.isArray(w)) return 'wording.x must be an object: {dm, replies?, dms_closed_reply?}.';
  const x = w as Record<string, unknown>;
  for (const k of Object.keys(x)) if (!['dm', 'replies', 'dms_closed_reply'].includes(k)) return `wording.x has an unknown field "${k}".`;
  if (typeof x.dm !== 'string' || !x.dm.trim()) return 'wording.x.dm (the DM with the link) is required.';
  if ([...dmText(x as XWording, 'x'.repeat(15))].length > DM_MAX) return `The X DM holds at most ${String(DM_MAX)} characters.`;
  if (x.replies !== undefined) {
    if (!Array.isArray(x.replies) || x.replies.some((r) => typeof r !== 'string' || !r.trim())) return 'wording.x.replies must be a list of non-empty strings.';
    for (const r of x.replies as string[]) {
      if (hasLink(r)) return 'X public replies carry no links (X bills a post with a link at $0.20, and the link belongs in the DM).';
      if ([...r].length > REPLY_MAX) return `X public replies hold at most ${String(REPLY_MAX)} characters.`;
    }
  }
  if (x.dms_closed_reply !== undefined) {
    if (typeof x.dms_closed_reply !== 'string' || !x.dms_closed_reply.trim()) return 'wording.x.dms_closed_reply must be a non-empty string when set.';
    if (hasLink(x.dms_closed_reply)) return 'wording.x.dms_closed_reply carries no link.';
    if ([...x.dms_closed_reply].length > REPLY_MAX) return `wording.x.dms_closed_reply holds at most ${String(REPLY_MAX)} characters.`;
  }
  return null;
}

/** The offer's X wording, or null when it has none or it no longer passes the checks. */
export function readXWording(offerWording: string): XWording | null {
  try {
    const x = (JSON.parse(offerWording) as { x?: unknown }).x;
    return x && !xWordingProblem(x) ? (x as XWording) : null;
  } catch {
    return null;
  }
}

export function fillUsername(text: string, handle: string | null): string {
  const name = cleanUsername(handle);
  return text.replace(/\{username\}/gi, name ?? 'there').trim();
}

/**
 * The DM as sent: `{username}` filled, nothing added. No STOP line (the creator, 2026-11-19: it reads as automated);
 * a reply of "stop" is still honoured quietly.
 */
export function dmText(w: XWording, handle: string | null): string {
  const body = fillUsername(w.dm, handle);
  return body;
}

/** Rotates through the replies by the send's id, so consecutive people get different wordings. */
export function pickReply(w: XWording, sendId: number, handle: string | null): string | null {
  const replies = (w.replies ?? []).map((r) => r.trim()).filter(Boolean);
  if (!replies.length) return null;
  return fillUsername(replies[sendId % replies.length]!, handle);
}
