/**
 * The YouTube access token. The Worker holds the creator's refresh token as a secret
 * and trades it at Google's token endpoint for an hour-long access token,
 * cached in `system`, encrypted with TOKEN_ENCRYPTION_KEY like Instagram's,
 * until a few minutes before it expires. Never logged.
 */
import { decryptAesGcm, encryptAesGcm } from '../crypto.ts';
import { systemSet } from '../db.ts';
import type { Subrequests } from '../subrequests.ts';
import type { Env } from '../types.ts';
import { exchangeRefreshToken } from './api.ts';

const TOKEN_KEY = 'youtube_access_token';
export const TOKEN_ERROR_KEY = 'youtube_token_error';
/** Refresh this long before expiry, so a token never runs out mid-run. */
export const TOKEN_EARLY_SECONDS = 5 * 60;

type Cached = { iv: string; ct: string; exp: number };

/** A short hash of the refresh token, stored with a token error so a new login makes the old error stale. */
export async function refreshFingerprint(refreshToken: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(refreshToken.trim()));
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The recorded token error, or null when there is none or it was recorded against an older refresh token. */
export function currentTokenError(raw: string | undefined, fingerprint: string | null): { at: number; error: string } | null {
  if (!raw) return null;
  const e = JSON.parse(raw) as { at: number; error: string; token?: string };
  // No fingerprint: recorded before fingerprints existed, so it can't be tied to today's secret; the next try re-records it.
  if (!e.token || e.token !== fingerprint) return null;
  return { at: e.at, error: e.error };
}

/** All three secrets set: otherwise the leg makes no calls at all. */
export function youtubeConfigured(env: Env): boolean {
  return Boolean(env.YOUTUBE_CLIENT_ID?.trim() && env.YOUTUBE_CLIENT_SECRET?.trim() && env.YOUTUBE_REFRESH_TOKEN?.trim());
}

/** One run's view of the token, so a run reads or refreshes it at most once. */
export class YoutubeAuth {
  #env: Env;
  #token: string | null = null;

  constructor(env: Env) {
    this.#env = env;
  }

  /** Null when there is no working token; the reason is in `system` under TOKEN_ERROR_KEY. Takes up to 3 subrequests. */
  async get(subrequests: Subrequests, now: number): Promise<string | null> {
    if (this.#token) return this.#token;
    const env = this.#env;
    if (!youtubeConfigured(env) || !subrequests.take(1)) return null;
    const row = await env.DB.prepare('SELECT value FROM system WHERE key = ?').bind(TOKEN_KEY).first<{ value: string }>();
    if (row) {
      try {
        const c = JSON.parse(row.value) as Cached;
        if (c.exp - TOKEN_EARLY_SECONDS > now) {
          this.#token = await decryptAesGcm(env.TOKEN_ENCRYPTION_KEY, c.iv, c.ct);
          return this.#token;
        }
      } catch {
        // A cache that won't decrypt (a rotated key) is simply refreshed.
      }
    }
    if (!subrequests.take(2)) return null;
    const res = await exchangeRefreshToken(env.YOUTUBE_CLIENT_ID!.trim(), env.YOUTUBE_CLIENT_SECRET!.trim(), env.YOUTUBE_REFRESH_TOKEN!.trim());
    if (!res.ok) {
      const why = res.error.reason === 'invalid_grant'
        ? 'Google refused the refresh token (revoked or expired). On the Mac run comment_client login --for worker, which puts the new token on the Worker.'
        : `Google's token endpoint answered ${String(res.error.status)}: ${res.error.message}`;
      console.error('youtube token refresh failed', res.error.status, res.error.reason);
      const token = await refreshFingerprint(env.YOUTUBE_REFRESH_TOKEN!);
      await systemSet(env.DB, TOKEN_ERROR_KEY, JSON.stringify({ at: now, error: why, token }));
      return null;
    }
    const enc = await encryptAesGcm(env.TOKEN_ENCRYPTION_KEY, res.accessToken);
    const cached: Cached = { iv: enc.iv, ct: enc.ciphertext, exp: now + res.expiresIn };
    await env.DB.batch([
      env.DB.prepare('INSERT INTO system (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(TOKEN_KEY, JSON.stringify(cached)),
      env.DB.prepare('DELETE FROM system WHERE key = ?').bind(TOKEN_ERROR_KEY),
    ]);
    this.#token = res.accessToken;
    return this.#token;
  }

  /** YouTube refused the token: forget it, so the next run fetches a fresh one. */
  async drop(): Promise<void> {
    this.#token = null;
    await this.#env.DB.prepare('DELETE FROM system WHERE key = ?').bind(TOKEN_KEY).run();
  }
}
