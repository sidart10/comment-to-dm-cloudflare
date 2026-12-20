import { http } from 'msw';

/**
 * A stand-in for api.x.com, strict like FakeMeta: a request with no route
 * fails the test in setup.ts. Defaults answer with the shapes X documents and
 * an empty mentions timeline and DM inbox.
 */
export type XCall = { method: string; path: string; query: Record<string, string>; authorization: string | null; body: unknown; at: number };
export type XReply = { status?: number; json: unknown; headers?: Record<string, string> } | { networkError: true };
type Responder = XReply | ((call: XCall) => XReply);
type Route = { method: string; pattern: RegExp; respond: Responder };

export const X_SELF = '1990000000000000001';
export const X_ACCESS_TOKEN = `${X_SELF}-testaccesstoken`;
/** The four X secrets, as test values. Merged into env only by the tests that want the X leg on. */
export const X_ENV = { X_API_KEY: 'x-consumer-key', X_API_SECRET: 'x-consumer-secret', X_ACCESS_TOKEN, X_ACCESS_SECRET: 'x-access-secret' };

function compile(path: string): RegExp {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:[a-z_]+/gi, '[^/]+');
  return new RegExp(`^${escaped}$`);
}

function defaultRoutes(): Route[] {
  let dm = 0;
  let post = 0;
  return [
    { method: 'GET', pattern: compile(['/2', 'users', ':id', 'mentions'].join('/')), respond: { json: { meta: { result_count: 0 } } } },
    { method: 'GET', pattern: compile('/2/dm_events'), respond: { json: { meta: { result_count: 0 } } } },
    { method: 'GET', pattern: compile(['/2', 'users', 'me'].join('/')), respond: { json: { data: { id: X_SELF, username: 'creatorhandle' } } } },
    {
      method: 'POST',
      pattern: compile('/2/dm_conversations/with/:id/messages'),
      respond: () => ({ status: 201, json: { data: { dm_conversation_id: `c-${String(++dm)}`, dm_event_id: `e-${String(dm)}` } } }),
    },
    { method: 'POST', pattern: compile('/2/tweets'), respond: () => ({ status: 201, json: { data: { id: `20${String(++post).padStart(17, '0')}`, text: 'ok' } } }) },
  ];
}

type Incoming = Pick<Request, 'url' | 'method' | 'headers' | 'text'>;

class FakeX {
  calls: XCall[] = [];
  unrouted: string[] = [];
  #routes: Route[] = defaultRoutes();

  reset(): void {
    this.calls = [];
    this.unrouted = [];
    this.#routes = defaultRoutes();
  }

  on(method: string, path: string, respond: Responder): void {
    this.#routes.unshift({ method, pattern: compile(path), respond });
  }

  callsTo(method: string, path: string): XCall[] {
    const pattern = compile(path);
    return this.calls.filter((c) => c.method === method && pattern.test(c.path));
  }

  get dms(): XCall[] {
    return this.callsTo('POST', '/2/dm_conversations/with/:id/messages');
  }

  get replies(): XCall[] {
    return this.callsTo('POST', '/2/tweets');
  }

  async handle(request: Incoming): Promise<Response> {
    const url = new URL(request.url);
    const text = request.method === 'GET' ? '' : await request.text();
    const call: XCall = {
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      authorization: request.headers.get('Authorization'),
      body: text ? (JSON.parse(text) as unknown) : null,
      at: Date.now(),
    };
    this.calls.push(call);
    const route = this.#routes.find((r) => r.method === call.method && r.pattern.test(call.path));
    if (!route) {
      this.unrouted.push(`${call.method} ${url.pathname}`);
      return Response.json({ title: 'FakeX has no route for this request' }, { status: 404 });
    }
    const reply = typeof route.respond === 'function' ? route.respond(call) : route.respond;
    if ('networkError' in reply) return Response.error();
    return Response.json(reply.json, { status: reply.status ?? 200, headers: reply.headers });
  }
}

export const fakeX = new FakeX();

export const xHandlers = [http.all('https://api.x.com/*', ({ request }) => fakeX.handle(request))];

/** A mention of @creatorhandle: by default a direct reply to `postId`. */
export function mention(o: { id: string; authorId: string; text: string; postId?: string; repliedTo?: string | null }) {
  const target = o.repliedTo === undefined ? o.postId : o.repliedTo;
  return {
    id: o.id,
    text: o.text,
    author_id: o.authorId,
    conversation_id: o.postId ?? o.id,
    ...(target ? { referenced_tweets: [{ type: 'replied_to', id: target }] } : {}),
  };
}

/** Answers the next mentions polls with these posts once (newest first), then nothing. */
export function serveMentions(tweets: ReturnType<typeof mention>[], users: { id: string; username: string }[]): void {
  let served = false;
  fakeX.on('GET', ['/2', 'users', ':id', 'mentions'].join('/'), () => {
    if (served || !tweets.length) return { json: { meta: { result_count: 0 } } };
    served = true;
    const sorted = [...tweets].sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1));
    return { json: { data: sorted, includes: { users }, meta: { result_count: sorted.length, newest_id: sorted[0]!.id, oldest_id: sorted.at(-1)!.id } } };
  });
}
