# saigyouji-api

Serverless backend API built on **Cloudflare Workers + KV** powering live status aggregation and future endpoints for [saigyouji.me](https://saigyouji.me).

## Architecture

```mermaid
flowchart LR
  Phone["Android HTTP Shortcuts"] -->|"POST /status (Bearer Token)"| Worker["Cloudflare Worker"]
  Worker -->|"Read / Write (TTL)"| KV["Workers KV"]
  Worker -->|"60s Edge Cache"| Steam["Steam Web API"]
  Worker -->|"45s Edge Cache"| LB["ListenBrainz API"]
  Site["saigyouji.me"] -->|"GET /status (60s Cache)"| Worker
```

### Status Resolution Priority (`GET /status`)

1. **Manual Preset (`KV`)** — User-triggered preset (`coffee`, `cooking`, `vrchat`, `rhythm`, `coding`) with automatic `expirationTtl` expiry, or `clear` for instant stealth mode.
2. **Steam In-Game** — Displays active game title only when actively playing (never exposes idle online/offline timestamps).
3. **ListenBrainz Now-Playing** — Displays live track & artist synced from mobile via Pano Scrobbler.
4. **Idle Fallback** — Returns `{ active: false }` so the frontend gracefully displays its localized default status.

## Endpoints

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/status` | Public | Returns current resolved status (`Cache-Control: public, max-age=60`). |
| `POST` | `/status` | `Bearer <STATUS_TOKEN>` | Updates or clears the manual KV preset (`{ "preset": "coffee", "ttlMinutes": 90 }`). |
| `GET` | `/releases` | Public | Returns cached latest GitHub Release tags for showcased repos (`Cache-Control: public, max-age=1800`). |

## Required Cloudflare Bindings & Secrets

Configure these in the Cloudflare Dashboard (**never commit secrets to Git**):

- **KV Namespace**: `STATUS_KV`
- **Secret**: `STATUS_TOKEN` — Private Bearer token for `POST /status`
- **Secret (optional)**: `STEAM_API_KEY` — Steam Web API key for in-game detection

## CI/CD Auto-Deployment

Every push to `main` runs unit tests (`npm test`) and automatically deploys the Worker via GitHub Actions (`cloudflare/wrangler-action@v3`).

Required GitHub Repository Secrets:

- `CLOUDFLARE_API_TOKEN` — Scoped API token (`Edit Cloudflare Workers` template)
- `CLOUDFLARE_ACCOUNT_ID` — Cloudflare Account ID
- `CLOUDFLARE_KV_ID` — `STATUS_KV` Namespace ID (injected into `wrangler.toml` at deploy time)

## Local Testing

Requires Node.js 20+:

```bash
npm test
```
