# saigyouji-api

[![Test & Deploy](https://github.com/Sai-yuyuko/saigyouji-api/actions/workflows/deploy.yml/badge.svg)](https://github.com/Sai-yuyuko/saigyouji-api/actions/workflows/deploy.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-f5a9c7.svg)](./LICENSE)
[![Runtime: Cloudflare Workers](https://img.shields.io/badge/Runtime-Cloudflare%20Workers-f38020.svg)](https://workers.cloudflare.com/)
[![Live Site](https://img.shields.io/badge/Site-saigyouji.me-8dbdf7.svg)](https://saigyouji.me)

Serverless backend API built on **Cloudflare Workers + KV** powering live status aggregation, GitHub Release version sync, and deployment metadata for [saigyouji.me](https://saigyouji.me).

## Endpoints

| Method | Path | Auth | Cache | Description |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/status` | Public | `max-age=60` | Returns the resolved live status (`manual` > `steam` > `music` > `idle`). |
| `POST` | `/status` | `Bearer <STATUS_TOKEN>` | None | Updates or clears the manual KV preset (`coffee`, `cooking`, `vrchat`, `rhythm`, `coding`, `clear`). |
| `GET` | `/releases` | Public | `max-age=1800` | Returns cached latest GitHub Release tags for showcased projects. |
| `GET` / `POST` | `/views` | Public | `max-age=60` / `no-store` | Privacy-first aggregate visit counter (zero cookies, zero IPs stored). |
| `POST` | `/ask` | Origin-restricted | `no-store` | Grounded Gemini Free-tier site assistant (200-char limit, daily KV cap, kill switch). |
| `GET` | `/version` | Public | `no-store` | Returns the currently deployed Git commit SHA and deploy timestamp. |

### Response Examples

`GET /status`
```json
{
  "active": true,
  "source": "steam",
  "preset": null,
  "game": "VRChat",
  "track": null,
  "artist": null,
  "updatedAt": null
}
```

`POST /status` (request body)
```json
{ "preset": "coffee", "ttlMinutes": 90 }
```

`GET /releases`
```json
{
  "releases": {
    "vrchat-whisper-osc": { "tag": "v0.1.0", "url": "https://github.com/Sai-yuyuko/vrchat-whisper-osc/releases/tag/v0.1.0" },
    "VRChatCaptureTranslator": { "tag": "v0.3.1", "url": "https://github.com/Sai-yuyuko/VRChatCaptureTranslator/releases/tag/v0.3.1" }
  }
}
```

`GET /version`
```json
{ "service": "saigyouji-api", "commit": "06b79ec", "deployedAt": "2026-12-12T16:05:40Z" }
```

## Architecture

```mermaid
flowchart LR
  Phone["Android HTTP Shortcuts"] -->|"POST /status (Bearer Token)"| Worker["Cloudflare Worker"]
  Worker -->|"Read / Write (TTL)"| KV["Workers KV"]
  Worker -->|"60s Edge Cache"| Steam["Steam Web API"]
  Worker -->|"45s Edge Cache"| LB["ListenBrainz API"]
  Worker -->|"1h Edge Cache"| GH["GitHub Releases API"]
  Site["saigyouji.me"] -->|"GET /status & /releases"| Worker
```

### Status Resolution Priority (`GET /status`)

1. **Manual Preset (`KV`)** — User-triggered preset with automatic `expirationTtl` expiry, or `clear` for instant stealth mode.
2. **Steam In-Game** — Displays active game title only when actively playing (never exposes idle online/offline timestamps).
3. **ListenBrainz Now-Playing** — Displays live track & artist synced from mobile via Pano Scrobbler.
4. **Idle Fallback** — Returns `{ "active": false }` so the frontend gracefully displays its localized default status.

## Local Development & Testing

Requires **Node.js 20+** (zero npm dependencies required for unit tests):

```bash
# Run offline unit tests (uses in-memory mock KV, no secrets needed)
npm test

# Optional: run locally with Wrangler
npx wrangler dev
```

For local `wrangler dev`, create a gitignored `.dev.vars` file with variable names only (never commit actual values):

```ini
STATUS_TOKEN=your-local-dev-token
STEAM_API_KEY=your-optional-steam-key
```

## Configuration & Secrets

Runtime credentials and deployment credentials are strictly separated:

### Cloudflare Workers (Runtime)
- **KV Namespace Binding**: `STATUS_KV` — Stores active manual preset with TTL
- **Secret**: `STATUS_TOKEN` — Private Bearer token required for `POST /status`
- **Secret (optional)**: `STEAM_API_KEY` — Steam Web API key for in-game detection

### GitHub Repository Secrets (CI/CD Only)
- `CLOUDFLARE_API_TOKEN` — Scoped token (`Edit Cloudflare Workers` template, restricted to one account)
- `CLOUDFLARE_ACCOUNT_ID` — Target Cloudflare Account ID
- `CLOUDFLARE_KV_ID` — `STATUS_KV` namespace ID injected into `wrangler.toml` at deploy time

## Security & Reliability Design

- **Strict Preset Allowlist & Auth**: `POST /status` validates a Bearer token against `env.STATUS_TOKEN` and accepts only predefined preset IDs (no arbitrary user text stored or rendered).
- **Scoped CORS**: `Access-Control-Allow-Origin` is restricted to `https://saigyouji.me` (plus `localhost` for local testing).
- **Automatic Expiry & Privacy**: Manual statuses auto-expire via Workers KV `expirationTtl` (clamped between 5 minutes and 12 hours), `clear` deletes immediately, and upstream integrations never expose offline timestamps or physical locations.
- **Caching & Graceful Degradation**: Edge/browser `Cache-Control` minimizes quota usage; upstream timeouts or errors degrade silently without failing `/status`.

## CI/CD, Rollback & Operations

```mermaid
flowchart LR
  Push["Push / PR"] --> Test["Unit Tests (node --test)"]
  Test -->|"main push only"| Deploy["Wrangler Deploy (serialized)"]
  Deploy --> Smoke["Smoke Test (/version & /status)"]
```

- **Least Privilege & Concurrency**: Workflow declares `permissions: contents: read`, serializes deployments via `concurrency` (`cancel-in-progress: false`), skips doc-only pushes via `paths-ignore`, and verifies live commit SHA with a retry smoke test.
- **Rollback**: Re-run a previous `main` workflow deployment in GitHub Actions or run `npx wrangler rollback` locally.
- **Dependency Maintenance**: `.github/dependabot.yml` checks GitHub Actions updates weekly.
