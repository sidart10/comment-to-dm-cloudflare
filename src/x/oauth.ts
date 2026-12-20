/**
 * OAuth 1.0a user-context signing for X, with Web Crypto HMAC-SHA1. The app's
 * DM permission rides on the creator's user token, and the v2 DM endpoints take OAuth
 * 1.0a, so no OAuth 2.0 refresh dance is needed in the Worker.
 *
 * Only query and form-encoded body parameters are signed: X's v2 JSON bodies
 * are not part of the signature base string.
 */

export type XCredentials = { apiKey: string; apiSecret: string; accessToken: string; accessSecret: string };

/** RFC 3986 percent-encoding, which OAuth requires; encodeURIComponent leaves !'()* alone. */
export function percentEncode(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function signatureBaseString(method: string, url: string, params: ReadonlyArray<readonly [string, string]>): string {
  const u = new URL(url);
  const base = `${u.protocol}//${u.host}${u.pathname}`;
  const all: [string, string][] = [...params.map(([k, v]) => [k, v] as [string, string])];
  for (const [k, v] of u.searchParams) all.push([k, v]);
  const encoded = all
    .map(([k, v]) => [percentEncode(k), percentEncode(v)] as const)
    .sort(([ak, av], [bk, bv]) => (ak === bk ? (av < bv ? -1 : av > bv ? 1 : 0) : ak < bk ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  return [method.toUpperCase(), percentEncode(base), percentEncode(encoded)].join('&');
}

export async function hmacSha1Base64(key: string, data: string): Promise<string> {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
  let bin = '';
  for (const b of sig) bin += String.fromCharCode(b);
  return btoa(bin);
}

export async function oauthSignature(
  method: string,
  url: string,
  params: ReadonlyArray<readonly [string, string]>,
  consumerSecret: string,
  tokenSecret: string,
): Promise<string> {
  return await hmacSha1Base64(`${percentEncode(consumerSecret)}&${percentEncode(tokenSecret)}`, signatureBaseString(method, url, params));
}

function nonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The Authorization header for one request. `formParams` only for an x-www-form-urlencoded body. */
export async function authorizationHeader(
  creds: XCredentials,
  method: string,
  url: string,
  opts: { formParams?: ReadonlyArray<readonly [string, string]>; nonce?: string; timestamp?: number } = {},
): Promise<string> {
  const oauth: [string, string][] = [
    ['oauth_consumer_key', creds.apiKey],
    ['oauth_nonce', opts.nonce ?? nonce()],
    ['oauth_signature_method', 'HMAC-SHA1'],
    ['oauth_timestamp', String(opts.timestamp ?? Math.floor(Date.now() / 1000))],
    ['oauth_token', creds.accessToken],
    ['oauth_version', '1.0'],
  ];
  const signature = await oauthSignature(method, url, [...oauth, ...(opts.formParams ?? [])], creds.apiSecret, creds.accessSecret);
  oauth.push(['oauth_signature', signature]);
  return `OAuth ${oauth.map(([k, v]) => `${percentEncode(k)}="${percentEncode(v)}"`).join(', ')}`;
}
