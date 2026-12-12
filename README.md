# saigyouji-api

[![Test & Deploy](https://github.com/Sai-yuyuko/saigyouji-api/actions/workflows/deploy.yml/badge.svg)](https://github.com/Sai-yuyuko/saigyouji-api/actions/workflows/deploy.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-f5a9c7.svg)](./LICENSE)
[![Runtime: Cloudflare Workers](https://img.shields.io/badge/Runtime-Cloudflare%20Workers-f38020.svg)](https://workers.cloudflare.com/)
[![Live Site](https://img.shields.io/badge/Site-saigyouji.me-8dbdf7.svg)](https://saigyouji.me)

Serverless backend API built on **Cloudflare Workers + KV** powering live status aggregation, GitHub Release sync, and future endpoints for [saigyouji.me](https://saigyouji.me).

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
| `GET` | `/version` | Public | Returns the currently deployed Git commit SHA & timestamp (`Cache-Control: no-store`). |

## CI/CD Pipeline

```mermaid
flowchart LR
  Push["Push / PR"] --> Test["Unit Tests (node --test)"]
  Test -->|"main push only"| Deploy["Wrangler Deploy (serialized)"]
  Deploy --> Smoke["Smoke Test (/status & /version)"]
```

- **Least Privilege**: Workflow uses `permissions: contents: read`; runtime secrets (`STATUS_TOKEN`, `STEAM_API_KEY`) stay exclusively in Cloudflare Workers Secrets.
- **Rollback**: Re-deploy any previous commit via GitHub Actions or `wrangler rollback`.
- **Maintenance**: Dependabot checks GitHub Actions dependencies weekly.

### Required Cloudflare Bindings & Secrets

- **KV Namespace**: `STATUS_KV`
- **Secret**: `STATUS_TOKEN` (private Bearer token for `POST /status`)
- **Secret (optional)**: `STEAM_API_KEY` (Steam Web API key for in-game detection)

### Required GitHub Repository Secrets

- `CLOUDFLARE_API_TOKEN` (`Edit Cloudflare Workers` scoped token)
- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_KV_ID` (`STATUS_KV` namespace ID injected at deploy time)

## Local Testing

Requires Node.js 20+:

```bash
npm test
```
