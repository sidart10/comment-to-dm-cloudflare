import { http } from 'msw';

/**
 * A stand-in for Google's token endpoint and the YouTube Data API, in the
 * shapes Google documents, recording every request. Strict like FakeMeta: a
 * Google path with no route fails the test. A test file that exercises the
 * YouTube leg installs `googleHandlers`; without them a Google request counts
 * as escaped in setup.ts, which is how the rest of the suite proves the leg
 * stays silent with its secrets unset.
 */

export type GoogleCall = {
  method: string;
  host: string;
  path: string;
  query: Record<string, string>;
  authorization: string | null;
  body: unknown;
  at: number;
};

export type GoogleReply = { status?: number; json: unknown } | { networkError: true };
type Responder = GoogleReply | ((call: GoogleCall) => GoogleReply);
type Route = { method: string; path: string; respond: Responder };

const HOSTS = ['oauth2.googleapis.com', 'www.googleapis.com', 'youtube.googleapis.com'];

/** One top-level comment as commentThreads.list returns it with part=snippet. */
export type FakeThread = {
  id: string;
  videoId: string;
  text: string;
  authorChannelId: string;
  handle: string;
  publishedAt: number;
  ownerChannelId?: string;
  /** Replies under it; commentThreads.list with part=snippet never returns these, but a careless reader might look. */
  replies?: Array<{ id: string; text: string; authorChannelId: string; handle: string }>;
};

export const OWNER_CHANNEL = 'UCowner000000000000000000';

export function threadJson(t: FakeThread) {
  return {
    kind: 'youtube#commentThread',
    id: t.id,
    snippet: {
      channelId: t.ownerChannelId ?? OWNER_CHANNEL,
      videoId: t.videoId,
      canReply: true,
      isPublic: true,
      totalReplyCount: t.replies?.length ?? 0,
      topLevelComment: {
        kind: 'youtube#comment',
        id: t.id,
        snippet: {
          channelId: t.ownerChannelId ?? OWNER_CHANNEL,
          videoId: t.videoId,
          textDisplay: t.text,
          textOriginal: t.text,
          authorDisplayName: t.handle,
          authorChannelId: { value: t.authorChannelId },
          publishedAt: new Date(t.publishedAt * 1000).toISOString(),
          updatedAt: new Date(t.publishedAt * 1000).toISOString(),
        },
      },
    },
    ...(t.replies?.length
      ? {
          replies: {
            comments: t.replies.map((r) => ({
              id: `${t.id}.${r.id}`,
              snippet: { parentId: t.id, textOriginal: r.text, authorDisplayName: r.handle, authorChannelId: { value: r.authorChannelId } },
            })),
          },
        }
      : {}),
  };
}

class FakeGoogle {
  calls: GoogleCall[] = [];
  unrouted: string[] = [];
  /** Threads per video, any order; served newest first, 100 a page. */
  threads: FakeThread[] = [];
  durations: Record<string, string> = {};
  tokensIssued = 0;
  repliesPosted = 0;
  #routes: Route[] = [];

  reset(): void {
    this.calls = [];
    this.unrouted = [];
    this.threads = [];
    this.durations = {};
    this.tokensIssued = 0;
    this.repliesPosted = 0;
    this.#routes = this.#defaults();
  }

  clearCalls(): void {
    this.calls = [];
  }

  on(method: string, path: string, respond: Responder): void {
    this.#routes.unshift({ method, path, respond });
  }

  callsTo(method: string, path: string): GoogleCall[] {
    return this.calls.filter((c) => c.method === method && c.path === path);
  }

  #defaults(): Route[] {
    return [
      {
        method: 'POST',
        path: '/token',
        respond: () => {
          this.tokensIssued++;
          return { json: { access_token: `ya29.fake-${String(this.tokensIssued)}`, expires_in: 3599, scope: 'https://www.googleapis.com/auth/youtube.force-ssl', token_type: 'Bearer' } };
        },
      },
      {
        method: 'GET',
        path: '/youtube/v3/commentThreads',
        respond: (call) => {
          const all = this.threads.filter((t) => t.videoId === call.query.videoId).sort((a, b) => b.publishedAt - a.publishedAt);
          const from = Number(call.query.pageToken ?? 0);
          const size = Number(call.query.maxResults ?? 20);
          const page = all.slice(from, from + size);
          return { json: { kind: 'youtube#commentThreadListResponse', items: page.map(threadJson), ...(from + size < all.length ? { nextPageToken: String(from + size) } : {}) } };
        },
      },
      {
        method: 'POST',
        path: '/youtube/v3/comments',
        respond: (call) => {
          this.repliesPosted++;
          const snippet = (call.body as { snippet: { parentId: string; textOriginal: string } }).snippet;
          return { json: { kind: 'youtube#comment', id: `${snippet.parentId}.reply${String(this.repliesPosted)}`, snippet } };
        },
      },
      {
        method: 'GET',
        path: '/youtube/v3/videos',
        respond: (call) => ({ json: { items: [{ id: call.query.id, contentDetails: { duration: this.durations[call.query.id ?? ''] ?? 'PT12M30S' } }] } }),
      },
    ];
  }

  async handle(request: Pick<Request, 'url' | 'method' | 'headers' | 'arrayBuffer'>): Promise<Response> {
    const url = new URL(request.url);
    let body: unknown = null;
    if (request.method !== 'GET') {
      const type = request.headers.get('Content-Type') ?? '';
      const text = new TextDecoder().decode(await request.arrayBuffer());
      body = type.includes('json') ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text));
    }
    const call: GoogleCall = {
      method: request.method,
      host: url.host,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      authorization: request.headers.get('Authorization'),
      body,
      at: Date.now(),
    };
    this.calls.push(call);
    const route = this.#routes.find((r) => r.method === call.method && r.path === call.path);
    if (!route) {
      this.unrouted.push(`${call.method} ${url.host}${url.pathname}`);
      return Response.json({ error: { code: 404, message: 'FakeGoogle has no route for this request' } }, { status: 404 });
    }
    const reply = typeof route.respond === 'function' ? route.respond(call) : route.respond;
    if ('networkError' in reply) return Response.error();
    return Response.json(reply.json, { status: reply.status ?? 200 });
  }
}

export const google = new FakeGoogle();

export const googleHandlers = HOSTS.map((host) => http.all(`https://${host}/*`, ({ request }) => google.handle(request)));

export const quotaExceeded: GoogleReply = {
  status: 403,
  json: { error: { code: 403, message: 'The request cannot be completed because you have exceeded your quota.', errors: [{ message: 'quota', domain: 'youtube.quota', reason: 'quotaExceeded' }] } },
};
