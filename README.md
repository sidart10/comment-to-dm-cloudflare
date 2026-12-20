# Comment-to-DM — Cloudflare Workers Companion App

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sidart10/comment-to-dm-cloudflare)

Self-hosted keyword **Comment-to-DM** automation for **[Content Studio](https://github.com/sidart10/content-studio-marketplace)**, running on a single **Cloudflare Worker + D1** database on your own account ($0/mo ManyChat alternative on Cloudflare's free tier). Built on the MIT-licensed [CharanMN7/ig-comment-dm](https://github.com/CharanMN7/ig-comment-dm) architecture.

<p align="center">
  <img src="assets/preview.png" alt="Comment-to-DM Cloudflare Worker Preview" width="100%" />
</p>

## What It Gives You

- **Keyword-triggered DMs:** Readers comment `GUIDE`, `TEMPLATE`, or any keyword on your Reel/post and receive an instant opener + quick-reply button + link delivery, paired with randomized public replies.
- **Dry-run-first CLI management:** Draft and preview rules locally via `cs dm plan` before explicitly pushing live rules via `cs dm apply --confirm`.
- **Owned metrics & contacts:** Every trigger, DM send, and tap count lives in your own Cloudflare D1 database — no third-party SaaS markups or per-contact tiers.

```mermaid
flowchart LR
    CLI["Local CLI (cs dm plan -> cs dm apply --confirm)"] -->|"Bearer AGENT_API_TOKEN"| WORKER["Cloudflare Worker + D1"]
    META["Instagram / Meta Webhook"] -->|"Verified Signature"| WORKER
    WORKER -->|"Opener + Button + Public Reply"| META
```

## Quick Deploy (1-Click)

1. Click **Deploy to Cloudflare** above to fork and provision the Worker and D1 database on your Cloudflare account.
2. Provide the required Worker secrets below via setup or `wrangler secret put`.
3. Apply the D1 migrations and connect your Instagram Professional (Creator/Business) account via your private admin URL.

## Worker Secrets Reference

| Secret | Required | Purpose |
|---|---|---|
| `AGENT_API_TOKEN` | Yes | Bearer token used by `cs dm status/plan/apply` (`openssl rand -hex 32`) |
| `META_APP_ID` / `META_APP_SECRET` | Yes | Your Meta Developer App credentials (Instagram Graph API v26.0) |
| `WEBHOOK_VERIFY_TOKEN` | Yes | Random token used once when verifying the Meta webhook endpoint |
| `TOKEN_ENCRYPTION_KEY` | Yes | 32-byte key encrypting stored OAuth tokens at rest in D1 |
| `SESSION_SIGNING_KEY` | Yes | Secret signing admin session cookies |
| `ADMIN_URL_SECRET` | Yes | Unguessable path prefix protecting the web admin console |
| `PUBLIC_BASE_URL` | Yes | Your deployed Worker origin (`https://<worker>.workers.dev`) |

## Manual Deploy

```bash
npm install
npx wrangler d1 create comment-to-dm
npx wrangler d1 migrations apply DB --remote
npx wrangler secret put AGENT_API_TOKEN
npm run deploy
```

## Connect Your Local Content Studio CLI

In your local workspace terminal (never paste secrets into agent chat):

```bash
cs keys set comment-dm
cs dm status
cs dm plan --post-id <id> --keyword GUIDE --dm-text "Here is the guide link!"
cs dm apply --post-id <id> --keyword GUIDE --dm-text "Here is the guide link!" --confirm
```

> Part of **[Content Studio Marketplace](https://github.com/sidart10/content-studio-marketplace)** — install the `content-studio-connect` plugin for guided `set-up-dm-offer` workflows.

## License

MIT — see [LICENSE](LICENSE).
