# Comment-to-DM — Cloudflare Workers Companion App

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sidart10/comment-to-dm-cloudflare)

Self-hosted keyword **Comment-to-DM** automation running on a single **Cloudflare Worker + D1** database on your own account. Built on the MIT-licensed [CharanMN7/ig-comment-dm](https://github.com/CharanMN7/ig-comment-dm) architecture.

## Quick Deploy (1-Click)

1. Click **Deploy to Cloudflare** above to fork and provision the Worker and D1 database on your Cloudflare account.
2. Provide the required Worker secrets (`AGENT_API_TOKEN`, `META_APP_ID`, `META_APP_SECRET`, `WEBHOOK_VERIFY_TOKEN`, `TOKEN_ENCRYPTION_KEY`, `SESSION_SIGNING_KEY`, `ADMIN_URL_SECRET`, `PUBLIC_BASE_URL`).
3. Apply the D1 migrations and connect your social accounts via the admin panel.

## Manual Deploy

```bash
npm install
npx wrangler d1 create comment-to-dm
npx wrangler d1 migrations apply DB --remote
npm run deploy
```

## Connect Your Local Content Studio CLI

```bash
cs keys set comment-dm
cs dm status
cs dm plan --post-id <id> --keyword GUIDE --dm-text "Here is the guide link!"
cs dm apply --post-id <id> --keyword GUIDE --dm-text "Here is the guide link!" --confirm
```

## License

MIT — see [LICENSE](LICENSE).
