/**
 * An offer's YouTube wording: `{replies: string[], short?: boolean}`. Each
 * reply is a public reply to the keyword comment, `{username}` the commenter's
 * @handle; a reply that doesn't start with the handle gets it put in front, so
 * YouTube notifies them. Replies rotate.
 *
 * `short` is the creator's word that the video is a Short. It decides how the link
 * travels: on long-form the reply carries the link, which clicks; on a Short
 * links in comments don't click, so the reply points to the profile link or a
 * domain people can type. The Data API has no "is a Short" field, and three
 * minutes or under doesn't prove one (a two-minute 16:9 video is long-form),
 * so the flag is approved with the wording and a duration read is only a
 * cross-check that raises a warning.
 */

export type YoutubeWording = { replies: string[]; short?: boolean };

export const YOUTUBE_REPLY_MAX = 1000;
/** YouTube counts Shorts up to three minutes long. */
export const SHORT_MAX_SECONDS = 180;
const BARE_URL = /\bhttps?:\/\/\S+|\bwww\.\S+/i;

export function youtubeWordingProblem(w: unknown): string | null {
  if (!w || typeof w !== 'object' || Array.isArray(w)) return 'wording.youtube must be an object: {replies: [...], short?: true}.';
  const { replies, short } = w as { replies?: unknown; short?: unknown };
  if (!Array.isArray(replies) || replies.length === 0) return 'wording.youtube.replies must be a non-empty list of replies.';
  for (const r of replies) {
    if (typeof r !== 'string' || !r.trim()) return 'Every wording.youtube reply must be non-empty text.';
    if ([...r].length > YOUTUBE_REPLY_MAX) return `A YouTube reply holds at most ${String(YOUTUBE_REPLY_MAX)} characters here.`;
  }
  if (short !== undefined && typeof short !== 'boolean') return 'wording.youtube.short must be true or false.';
  return null;
}

export function readYoutubeWording(wordingJson: string): YoutubeWording | null {
  try {
    const yt = (JSON.parse(wordingJson) as { youtube?: unknown }).youtube;
    if (youtubeWordingProblem(yt)) return null;
    const w = yt as YoutubeWording;
    return { replies: w.replies.map((r) => r.trim()), short: w.short === true };
  } catch {
    return null;
  }
}

/** The handle as it's mentioned: YouTube gives `@name`; an older display name without one is used as it is. */
export function mention(handle: string | null): string {
  return (handle ?? '').trim();
}

export function renderReply(w: YoutubeWording, handle: string | null, index: number): string {
  const at = mention(handle);
  const text = (w.replies[index % w.replies.length] ?? '').split('{username}').join(at).trim();
  if (!at || text.startsWith(at)) return text;
  return `${at} ${text}`;
}

/** What the creator should fix before people see it. Warnings only: the approved wording still goes out. */
export function youtubeWordingWarnings(w: YoutubeWording, link: string, durationSeconds: number | null): string[] {
  const out: string[] = [];
  const bare = w.replies.some((r) => BARE_URL.test(r));
  if (w.short && bare) {
    out.push("This leg is a Short, and links in Shorts comments don't click. Point the replies to the link on the channel profile, or a domain people can type (like creator-guides.org/guide), instead of a https:// address.");
  }
  if (!w.short && durationSeconds !== null && durationSeconds <= SHORT_MAX_SECONDS && bare) {
    out.push(`This video is ${String(durationSeconds)} seconds long, so it may be a Short, where comment links don't click. If it is, set wording.youtube.short to true and point to the profile link or a typed domain.`);
  }
  if (!w.short && !w.replies.some((r) => r.includes(link) || BARE_URL.test(r))) {
    out.push("On long-form the reply carries the link, and these replies have none. Add the offer's link to them.");
  }
  return out;
}

export const PIN_REMINDER =
  "Pin the offer comment on each YouTube video by hand: YouTube's API can't pin. In YouTube Studio, open the video's comments, post the offer comment as the channel, then ⋮ → Pin. It covers people waiting in the queue.";
