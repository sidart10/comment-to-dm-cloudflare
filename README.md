# Comment-to-DM — Cloudflare Workers Companion App

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sidart10/comment-to-dm-cloudflare)
<a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPLv3-blue.svg" alt="License: GNU AGPLv3" /></a>

Self-hosted keyword **Comment-to-DM** automation for **[Content Studio](https://github.com/sidart10/content-studio-marketplace)**, running on a single **Cloudflare Worker + D1** database on your own account ($0/mo ManyChat alternative on Cloudflare's free tier). Built on the MIT-licensed [CharanMN7/ig-comment-dm](https://github.com/CharanMN7/ig-comment-dm) architecture.

<p align="center">
  <img src="assets/preview.png" alt="Comment-to-DM Cloudflare Worker Preview" width="100%" />
</p>

## What It Gives You

- **Keyword-triggered DMs:** Readers comment `GUIDE`, `TEMPLATE`, or any keyword on your Reel/post and receive an instant opener + quick-reply button + link delivery, paired with randomized public replies.
- **Dry-run-first CLI management:** Draft and preview rules locally via `cs dm plan` before explicitly pushing live rules via `cs dm apply --confirm` (calling `/api/agent/*`).
- **Owned metrics & contacts:** Every trigger, DM send, and tap count lives in your own Cloudflare D1 database — no third-party SaaS markups or per-contact tiers.

```mermaid
flowchart LR
    CLI["Local CLI (cs dm status/plan/apply/offers)"] -->|"Bearer AGENT_API_TOKEN -> /api/agent/*"| WORKER["Cloudflare Worker + D1"]
    META["Instagram / Meta Webhook"] -->|"Signed with FACEBOOK_APP_SECRET"| WORKER
    WORKER -->|"Opener + Button + Public Reply"| META
```

## Quick Deploy (1-Click)

1. Click **Deploy to Cloudflare** above to fork and provision the Worker and D1 database (`comment-to-dm`, resolved by name in `wrangler.toml`) on your Cloudflare account.
2. Provide every required Worker secret below — including **`FACEBOOK_APP_SECRET`** (Meta signs live webhooks with the Facebook App Secret from *App settings -> Basic*, which differs from `META_APP_SECRET`).
3. Apply the D1 migrations (`npm run db:migrate`) and connect your Instagram Professional (Creator/Business) account via your private admin URL.

## Worker Secrets Reference

| Secret | Required | Purpose |
|---|---|---|
| `AGENT_API_TOKEN` | Yes | Bearer token protecting `/api/agent/*` for `cs dm status/plan/apply/offers` (`openssl rand -hex 32`) |
| `META_APP_ID` / `META_APP_SECRET` | Yes | Your Meta Developer Instagram App credentials (Instagram Graph API v23.0) |
| `FACEBOOK_APP_SECRET` | Yes | Facebook App Secret (*App settings -> Basic -> Show*) used by Meta to sign live webhook payloads |
| `WEBHOOK_VERIFY_TOKEN` | Yes | Random token used once when verifying the Meta webhook endpoint |
| `TOKEN_ENCRYPTION_KEY` | Yes | 32-byte base64 key encrypting stored OAuth tokens at rest in D1 (`openssl rand -base64 32`) |
| `SESSION_SIGNING_KEY` | Yes | Separate 32-byte base64 key signing admin session cookies (`openssl rand -base64 32`) |
| `ADMIN_URL_SECRET` | Yes | Unguessable path prefix protecting the web admin console |
| `PUBLIC_BASE_URL` | Yes | Your deployed Worker origin (`https://<worker>.workers.dev`) |

## Manual Deploy

```bash
npm install
npm run setup
# Or step by step:
npx wrangler deploy
npm run db:migrate
npx wrangler secret put AGENT_API_TOKEN
npx wrangler secret put FACEBOOK_APP_SECRET
npm run doctor
```

## Connect Your Local Content Studio CLI

In your local workspace terminal (never paste secrets into agent chat):

```bash
cs keys set comment-dm
cs dm status
cs dm plan --post-id <id> --keyword GUIDE --dm-text "Here is the guide link!"
cs dm apply --post-id <id> --keyword GUIDE --dm-text "Here is the guide link!" --confirm
```

> Part of **[Content Studio Marketplace](https://github.com/sidart10/content-studio-marketplace)** — install the `content-studio` plugin for guided `set-up-dm-offer` workflows.

## License

[GNU AGPLv3](LICENSE) (`AGPL-3.0-only`) — see [LICENSE](LICENSE), [LICENSE.md](LICENSE.md), and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) (preserving the upstream MIT notice for `CharanMN7/ig-comment-dm`).
