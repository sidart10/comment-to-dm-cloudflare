/**
 * Every Google call the YouTube leg makes. Google's JSON is typed narrowly
 * here and nowhere else. The token exchange matches the content agent's
 * working client (tools/posting/platforms/youtube/comment_client.py).
 */
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const YOUTUBE_API = 'https://www.googleapis.com/youtube/v3';
const TIMEOUT_MS = 10_000;

export type GoogleError = { status: number; reason: string | null; message: string };

/**
 * What a refusal means for trying again. `quota`: the project's daily units
 * are gone until midnight Pacific. `rate`: too fast, wait a little. `transient`:
 * Google's own trouble (5xx, or no answer to a read). `token`: the access
 * token was refused. `final`: anything else (comments off, comment deleted,
 * the account can't comment), so never again.
 */
export type Refusal = 'quota' | 'rate' | 'transient' | 'token' | 'final';

export function classifyRefusal(e: GoogleError): Refusal {
  if (e.reason === 'quotaExceeded' || e.reason === 'dailyLimitExceeded') return 'quota';
  if (e.status === 429 || e.reason === 'rateLimitExceeded' || e.reason === 'userRateLimitExceeded') return 'rate';
  if (e.status === 0 || e.status >= 500) return 'transient';
  if (e.status === 401) return 'token';
  return 'final';
}

type GoogleErrorJson = {
  error?: string | { code?: number; message?: string; errors?: Array<{ reason?: string }> };
  error_description?: string;
};

function parseError(status: number, text: string): GoogleError {
  try {
    const j = JSON.parse(text) as GoogleErrorJson;
    if (typeof j.error === 'string') return { status, reason: j.error, message: j.error_description ?? j.error };
    const reason = j.error?.errors?.[0]?.reason ?? null;
    return { status, reason, message: j.error?.message ?? text.slice(0, 300) };
  } catch {
    return { status, reason: null, message: text.slice(0, 300) || `HTTP ${String(status)}` };
  }
}

function networkError(err: unknown): GoogleError {
  return { status: 0, reason: null, message: err instanceof Error ? err.message : String(err) };
}

export type TokenResult = { ok: true; accessToken: string; expiresIn: number } | { ok: false; error: GoogleError };

export async function exchangeRefreshToken(clientId: string, clientSecret: string, refreshToken: string): Promise<TokenResult> {
  try {
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, error: parseError(res.status, text) };
    const j = JSON.parse(text) as { access_token?: string; expires_in?: number };
    if (!j.access_token) return { ok: false, error: { status: res.status, reason: null, message: 'Google returned no access token' } };
    return { ok: true, accessToken: j.access_token, expiresIn: typeof j.expires_in === 'number' ? j.expires_in : 3600 };
  } catch (err) {
    return { ok: false, error: networkError(err) };
  }
}

/** One top-level comment. `ownerChannelId` is the video's channel, so a comment by it is the creator's own. */
export type YtThread = {
  threadId: string;
  commentId: string;
  ownerChannelId: string | null;
  authorChannelId: string | null;
  /** authorDisplayName, which YouTube has returned as the @handle since 2024. */
  handle: string | null;
  text: string;
  publishedAt: number;
  canReply: boolean;
};

type ThreadJson = {
  id?: string;
  snippet?: {
    channelId?: string;
    canReply?: boolean;
    topLevelComment?: {
      id?: string;
      snippet?: { authorDisplayName?: string; authorChannelId?: { value?: string }; textOriginal?: string; textDisplay?: string; publishedAt?: string };
    };
  };
};

export type ListResult = { ok: true; threads: YtThread[]; nextPageToken: string | null } | { ok: false; error: GoogleError };

/** One page of a video's top-level comments, newest first. Replies to comments are never read. */
export async function listCommentThreads(token: string, videoId: string, pageToken?: string): Promise<ListResult> {
  const url = new URL(`${YOUTUBE_API}/commentThreads`);
  url.searchParams.set('part', 'snippet');
  url.searchParams.set('videoId', videoId);
  url.searchParams.set('order', 'time');
  url.searchParams.set('textFormat', 'plainText');
  url.searchParams.set('maxResults', '100');
  if (pageToken) url.searchParams.set('pageToken', pageToken);
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await res.text();
    if (!res.ok) return { ok: false, error: parseError(res.status, text) };
    const j = JSON.parse(text) as { items?: ThreadJson[]; nextPageToken?: string };
    const threads: YtThread[] = [];
    for (const t of j.items ?? []) {
      const top = t.snippet?.topLevelComment;
      const s = top?.snippet;
      const at = s?.publishedAt ? Math.floor(Date.parse(s.publishedAt) / 1000) : NaN;
      if (!t.id || !top?.id || !Number.isFinite(at)) continue;
      threads.push({
        threadId: t.id,
        commentId: top.id,
        ownerChannelId: t.snippet?.channelId ?? null,
        authorChannelId: s?.authorChannelId?.value ?? null,
        handle: s?.authorDisplayName?.trim() || null,
        text: s?.textOriginal ?? s?.textDisplay ?? '',
        publishedAt: at,
        canReply: t.snippet?.canReply !== false,
      });
    }
    return { ok: true, threads, nextPageToken: j.nextPageToken ?? null };
  } catch (err) {
    return { ok: false, error: networkError(err) };
  }
}

/**
 * `sent`: YouTube confirmed the reply. `refused`: it answered and nothing was
 * posted. `unknown`: no answer, so the reply may be up; never retried.
 */
export type InsertResult =
  | { outcome: 'sent'; replyId: string | null }
  | { outcome: 'refused'; error: GoogleError }
  | { outcome: 'unknown'; detail: string };

export async function insertReply(token: string, parentId: string, text: string): Promise<InsertResult> {
  let res: Response;
  try {
    res = await fetch(`${YOUTUBE_API}/comments?part=snippet`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ snippet: { parentId, textOriginal: text } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    return { outcome: 'unknown', detail: err instanceof Error ? err.message : String(err) };
  }
  let body: string;
  try {
    body = await res.text();
  } catch (err) {
    // Headers arrived; a 2xx then means it was posted, anything else that it may have been.
    if (res.ok) return { outcome: 'sent', replyId: null };
    return { outcome: 'unknown', detail: err instanceof Error ? err.message : String(err) };
  }
  if (!res.ok) return { outcome: 'refused', error: parseError(res.status, body) };
  try {
    return { outcome: 'sent', replyId: (JSON.parse(body) as { id?: string }).id ?? null };
  } catch {
    return { outcome: 'sent', replyId: null };
  }
}

/** ISO 8601 durations as videos.list gives them: PT1M5S, PT1H2M, P1DT2H. */
export function parseIsoDuration(d: string): number | null {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(d);
  if (!m) return null;
  const [, days, h, min, s] = m.map((v) => Number(v ?? 0));
  return (days ?? 0) * 86400 + (h ?? 0) * 3600 + (min ?? 0) * 60 + (s ?? 0);
}

export type DurationResult = { ok: true; seconds: number | null } | { ok: false; error: GoogleError };

export async function videoDuration(token: string, videoId: string): Promise<DurationResult> {
  const url = new URL(`${YOUTUBE_API}/videos`);
  url.searchParams.set('part', 'contentDetails');
  url.searchParams.set('id', videoId);
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await res.text();
    if (!res.ok) return { ok: false, error: parseError(res.status, text) };
    const j = JSON.parse(text) as { items?: Array<{ contentDetails?: { duration?: string } }> };
    const d = j.items?.[0]?.contentDetails?.duration;
    return { ok: true, seconds: d ? parseIsoDuration(d) : null };
  } catch (err) {
    return { ok: false, error: networkError(err) };
  }
}
