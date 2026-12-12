// ============================================================================
// Cloudflare Worker: Lightweight Live Status API for saigyouji.me
//
// Required bindings in Cloudflare Dashboard (Settings -> Variables & Bindings):
//   1. KV Namespace binding:  STATUS_KV
//   2. Encrypted Secret:      STATUS_TOKEN    (private Bearer token for POST)
//   3. Encrypted Secret:      STEAM_API_KEY   (optional, for Steam in-game status)
//
// Zero secrets are stored in this file — safe to commit to a public GitHub repo.
// ============================================================================

const STEAM_ID = "76561199182283731";
const LISTENBRAINZ_USER = "yuyuko258";
const GITHUB_OWNER = "Sai-yuyuko";
const RELEASE_REPOS = [
  "vrchat-whisper-osc",
  "VRChatCaptureTranslator"
];

const ALLOWED_PRESETS = new Set([
  "coffee",
  "cooking",
  "vrchat",
  "rhythm",
  "coding",
  "clear"
]);

const ALLOWED_ORIGINS = new Set([
  "https://saigyouji.me",
  "https://www.saigyouji.me",
  "http://localhost",
  "http://127.0.0.1"
]);

const KV_KEY = "current_status";
const VIEWS_KEY = "site_views_total";
const DEFAULT_TTL_MINUTES = 90;
const MIN_TTL_MINUTES = 5;
const MAX_TTL_MINUTES = 720; // 12 hours

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const allowOrigin =
    ALLOWED_ORIGINS.has(origin) || origin.startsWith("http://localhost:") || origin.startsWith("http://127.0.0.1:")
      ? origin
      : "https://saigyouji.me";

  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Vary": "Origin"
  };
}

function jsonResponse(data, status, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders
    }
  });
}

async function fetchSteamInGame(env) {
  if (!env.STEAM_API_KEY) return null;
  const endpoint = `https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v0002/?key=${encodeURIComponent(env.STEAM_API_KEY)}&steamids=${STEAM_ID}`;
  try {
    const res = await fetch(endpoint, {
      cf: { cacheTtl: 60, cacheEverything: true }
    });
    if (!res.ok) return null;
    const data = await res.json();
    const player = data?.response?.players?.[0];
    const game = typeof player?.gameextrainfo === "string" ? player.gameextrainfo.trim() : "";
    if (!game) return null;
    return game.slice(0, 64);
  } catch {
    return null;
  }
}

async function fetchListenBrainzNowPlaying() {
  if (!LISTENBRAINZ_USER) return null;
  const endpoint = `https://api.listenbrainz.org/1/user/${encodeURIComponent(LISTENBRAINZ_USER)}/playing-now`;
  try {
    const res = await fetch(endpoint, {
      headers: { "User-Agent": "saigyouji.me-status-worker/1.0" },
      cf: { cacheTtl: 45, cacheEverything: true }
    });
    if (!res.ok) return null;
    const data = await res.json();
    const payload = data?.payload;
    if (!payload?.playing_now || !Array.isArray(payload.listens) || payload.listens.length === 0) {
      return null;
    }
    const meta = payload.listens[0]?.track_metadata;
    const track = typeof meta?.track_name === "string" ? meta.track_name.trim() : "";
    const artist = typeof meta?.artist_name === "string" ? meta.artist_name.trim() : "";
    if (!track) return null;
    return {
      track: track.slice(0, 60),
      artist: artist.slice(0, 48)
    };
  } catch {
    return null;
  }
}

async function fetchLatestReleases() {
  const entries = await Promise.all(
    RELEASE_REPOS.map(async (repo) => {
      const endpoint = `https://api.github.com/repos/${GITHUB_OWNER}/${repo}/releases/latest`;
      try {
        const res = await fetch(endpoint, {
          headers: {
            "User-Agent": "saigyouji-api/1.0",
            "Accept": "application/vnd.github+json"
          },
          cf: { cacheTtl: 3600, cacheEverything: true }
        });
        if (!res.ok) return [repo, null];
        const data = await res.json();
        if (!data?.tag_name) return [repo, null];
        return [repo, { tag: String(data.tag_name), url: String(data.html_url || "") }];
      } catch {
        return [repo, null];
      }
    })
  );

  const releases = {};
  for (const [repo, info] of entries) {
    if (info) releases[repo] = info;
  }
  return releases;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    // GET/POST /views — Cookie-free, IP-free aggregate page view counter
    if (url.pathname === "/views") {
      if (request.method === "GET") {
        const current = Number(await env.STATUS_KV.get(VIEWS_KEY)) || 0;
        return jsonResponse({ views: current }, 200, { ...cors, "Cache-Control": "public, max-age=60" });
      }
      if (request.method === "POST") {
        const current = Number(await env.STATUS_KV.get(VIEWS_KEY)) || 0;
        const next = current + 1;
        await env.STATUS_KV.put(VIEWS_KEY, String(next));
        return jsonResponse({ views: next }, 200, { ...cors, "Cache-Control": "no-store" });
      }
      return jsonResponse({ error: "Method not allowed" }, 405, cors);
    }

    // GET /version — Deployed commit SHA for quick live verification & rollback audits
    if (url.pathname === "/version") {
      if (request.method !== "GET") {
        return jsonResponse({ error: "Method not allowed" }, 405, cors);
      }
      return jsonResponse(
        {
          service: "saigyouji-api",
          commit: env.DEPLOY_COMMIT || "local",
          deployedAt: env.DEPLOY_TIME || null
        },
        200,
        { ...cors, "Cache-Control": "no-store" }
      );
    }

    // GET /releases — Cached latest GitHub Release tags for Works page
    if (url.pathname === "/releases") {
      if (request.method !== "GET") {
        return jsonResponse({ error: "Method not allowed" }, 405, cors);
      }
      const releases = await fetchLatestReleases();
      return jsonResponse(
        { releases },
        200,
        { ...cors, "Cache-Control": "public, max-age=1800" }
      );
    }

    if (url.pathname !== "/status" && url.pathname !== "/") {
      return jsonResponse({ error: "Not found" }, 404, cors);
    }

    // GET /status — Priority: 1. Manual preset -> 2. Steam in-game -> 3. ListenBrainz now-playing -> 4. Idle
    if (request.method === "GET") {
      const cacheHeaders = { ...cors, "Cache-Control": "public, max-age=60" };

      const raw = await env.STATUS_KV.get(KV_KEY);
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && ALLOWED_PRESETS.has(parsed.preset)) {
            return jsonResponse(
              { active: true, source: "manual", preset: parsed.preset, game: null, track: null, artist: null, updatedAt: parsed.updatedAt },
              200,
              cacheHeaders
            );
          }
        } catch {
          // Ignore malformed KV payload
        }
      }

      const steamGame = await fetchSteamInGame(env);
      if (steamGame) {
        return jsonResponse(
          { active: true, source: "steam", preset: null, game: steamGame, track: null, artist: null, updatedAt: null },
          200,
          cacheHeaders
        );
      }

      const music = await fetchListenBrainzNowPlaying();
      if (music) {
        return jsonResponse(
          { active: true, source: "music", preset: null, game: null, track: music.track, artist: music.artist, updatedAt: null },
          200,
          cacheHeaders
        );
      }

      return jsonResponse(
        { active: false, source: null, preset: null, game: null, track: null, artist: null, updatedAt: null },
        200,
        cacheHeaders
      );
    }

    // POST /status — Authenticated manual status update
    if (request.method === "POST") {
      const authHeader = request.headers.get("Authorization") || "";
      const expected = env.STATUS_TOKEN ? `Bearer ${env.STATUS_TOKEN}` : "";

      if (!expected || authHeader !== expected) {
        return jsonResponse({ error: "Unauthorized" }, 401, cors);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, 400, cors);
      }

      const preset = typeof body.preset === "string" ? body.preset.trim().toLowerCase() : "";
      if (!ALLOWED_PRESETS.has(preset)) {
        return jsonResponse(
          { error: "Invalid preset", allowed: Array.from(ALLOWED_PRESETS) },
          400,
          cors
        );
      }

      if (preset === "clear") {
        await env.STATUS_KV.delete(KV_KEY);
        return jsonResponse({ ok: true, active: false, preset: null }, 200, cors);
      }

      const rawMinutes = Number(body.ttlMinutes);
      const ttlMinutes = Number.isFinite(rawMinutes)
        ? Math.min(MAX_TTL_MINUTES, Math.max(MIN_TTL_MINUTES, Math.round(rawMinutes)))
        : DEFAULT_TTL_MINUTES;

      const payload = {
        preset,
        updatedAt: new Date().toISOString()
      };

      await env.STATUS_KV.put(KV_KEY, JSON.stringify(payload), {
        expirationTtl: ttlMinutes * 60
      });

      return jsonResponse(
        { ok: true, active: true, preset, ttlMinutes, updatedAt: payload.updatedAt },
        200,
        cors
      );
    }

    return jsonResponse({ error: "Method not allowed" }, 405, cors);
  }
};
