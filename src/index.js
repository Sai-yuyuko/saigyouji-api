// ============================================================================
// Cloudflare Worker: Lightweight Live Status API for saigyouji.me
//
// Required bindings in Cloudflare Dashboard (Settings -> Variables & Bindings):
//   1. KV Namespace binding:  STATUS_KV
//   2. Encrypted Secret:      STATUS_TOKEN    (private Bearer token for POST /status)
//   3. Encrypted Secret:      STEAM_API_KEY   (optional, for Steam in-game status)
//   4. Encrypted Secret:      GEMINI_API_KEY  (optional, Free-tier key for POST /ask)
//
// Zero secrets are stored in this file — safe to commit to a public GitHub repo.
// ============================================================================

import { SITE_SYSTEM_INSTRUCTION } from "./site-knowledge.js";

const STEAM_ID = "76561199182283731";
const LISTENBRAINZ_USER = "yuyuko258";
const GITHUB_OWNER = "Sai-yuyuko";
const RELEASE_REPOS = [
  "vrchat-whisper-osc",
  "VRChatCaptureTranslator"
];
const DEFAULT_GEMINI_MODEL = "gemini-flash-lite-latest";
const DEFAULT_VERIFY_URL = "https://awmc-verify-deploy.onrender.com";
const MAX_QUESTION_CHARS = 200;
const DEFAULT_ASK_DAILY_LIMIT = 50;
const ASK_SESSION_LIMIT = 5;
const ASK_SESSION_TTL_SEC = 600; // 10 minutes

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
const RECOLLECTION_LETTER_KEY = "recollection_letter_v1";
const RECOLLECTION_FRAGMENTS = new Set(["origin", "creation", "melody", "journey", "time"]);
const VISITOR_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;

async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function signRecollectionReceipt(secret, visitorId, fragment, ts) {
  const sig = await hmacHex(secret, `recollection:v1:${visitorId}:${fragment}:${ts}`);
  return { v: visitorId, f: fragment, t: ts, sig };
}

async function verifyRecollectionReceipt(secret, visitorId, receipt) {
  if (!receipt || typeof receipt !== "object") return false;
  const { v, f, t, sig } = receipt;
  if (v !== visitorId || !RECOLLECTION_FRAGMENTS.has(f)) return false;
  if (!Number.isInteger(t) || t <= 0 || typeof sig !== "string" || !HEX_64_RE.test(sig)) return false;
  const expected = await hmacHex(secret, `recollection:v1:${v}:${f}:${t}`);
  return timingSafeEqualStr(sig, expected);
}
const DEFAULT_TTL_MINUTES = 90;
const MIN_TTL_MINUTES = 5;
const MAX_TTL_MINUTES = 720; // 12 hours

function isAllowedOrigin(origin) {
  return (
    ALLOWED_ORIGINS.has(origin) ||
    origin.startsWith("http://localhost:") ||
    origin.startsWith("http://127.0.0.1:")
  );
}

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const allowOrigin = isAllowedOrigin(origin) ? origin : "https://saigyouji.me";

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

    // POST /ask — Grounded Gemini Free-tier site assistant with strict guardrails
    if (url.pathname === "/ask") {
      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405, cors);
      }

      if (env.ASK_ENABLED === "false" || !env.GEMINI_API_KEY) {
        return jsonResponse(
          { error: "Assistant is currently offline (GEMINI_API_KEY not configured)." },
          503,
          { ...cors, "Cache-Control": "no-store" }
        );
      }

      const origin = request.headers.get("Origin") || "";
      if (!isAllowedOrigin(origin)) {
        return jsonResponse({ error: "Forbidden origin" }, 403, cors);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, 400, cors);
      }

      const question = typeof body?.question === "string" ? body.question.trim() : "";
      if (!question || question.length > MAX_QUESTION_CHARS) {
        return jsonResponse(
          { error: `Question must be 1–${MAX_QUESTION_CHARS} characters.` },
          400,
          cors
        );
      }

      // Server-side session & one-time AWMC-Verify pass_token validation
      let activeSessionToken = null;
      let nextRemaining = null;
      let nextExpiresAt = null;
      let sessionKvKey = null;

      if (env.AWMC_VERIFY_ENABLED !== "false") {
        const incomingSession = typeof body?.sessionToken === "string" ? body.sessionToken.trim() : "";
        let sessionValid = false;

        if (incomingSession) {
          const candidateKey = `ask_sess_${incomingSession}`;
          const rawSess = await env.STATUS_KV.get(candidateKey);
          if (rawSess) {
            try {
              const parsed = JSON.parse(rawSess);
              const now = Date.now();
              if (parsed && typeof parsed.remaining === "number" && parsed.remaining > 0 && parsed.expiresAt > now) {
                sessionValid = true;
                activeSessionToken = incomingSession;
                nextRemaining = parsed.remaining - 1;
                nextExpiresAt = parsed.expiresAt;
                sessionKvKey = candidateKey;
              }
            } catch {
              // Ignore malformed session entry
            }
          }
        }

        if (!sessionValid) {
          const passToken = typeof body?.passToken === "string"
            ? body.passToken.trim()
            : (typeof body?.pass_token === "string" ? body.pass_token.trim() : "");
          if (!passToken) {
            return jsonResponse(
              { error: "Please complete the visual verification challenge first.", requireVerify: true },
              403,
              { ...cors, "Cache-Control": "no-store" }
            );
          }

          const verifyBase = (env.AWMC_VERIFY_URL || DEFAULT_VERIFY_URL).replace(/\/+$/, "");
          try {
            const vRes = await fetch(`${verifyBase}/api/captcha/validate-pass`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ pass_token: passToken })
            });
            if (!vRes.ok) {
              return jsonResponse(
                { error: "Verification service is waking up. Please try again shortly." },
                503,
                { ...cors, "Cache-Control": "no-store" }
              );
            }
            const vData = await vRes.json();
            if (!vData?.valid) {
              return jsonResponse(
                { error: "Verification expired or invalid. Please solve a new challenge.", requireVerify: true },
                403,
                { ...cors, "Cache-Control": "no-store" }
              );
            }
          } catch {
            return jsonResponse(
              { error: "Verification service unreachable. Please try again shortly." },
              503,
              { ...cors, "Cache-Control": "no-store" }
            );
          }

          // Mint a 10-minute session token good for ASK_SESSION_LIMIT total questions (1 used now)
          activeSessionToken = crypto.randomUUID();
          nextRemaining = ASK_SESSION_LIMIT - 1;
          nextExpiresAt = Date.now() + ASK_SESSION_TTL_SEC * 1000;
          sessionKvKey = `ask_sess_${activeSessionToken}`;
        }
      }

      const dailyLimit = Number(env.ASK_DAILY_LIMIT) || DEFAULT_ASK_DAILY_LIMIT;
      const dayKey = `ask_daily_${new Date().toISOString().slice(0, 10)}`;
      const usedToday = Number(await env.STATUS_KV.get(dayKey)) || 0;
      if (usedToday >= dailyLimit) {
        return jsonResponse(
          { error: "Daily assistant limit reached. Please try again tomorrow." },
          429,
          { ...cors, "Cache-Control": "no-store" }
        );
      }

      const model = env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": env.GEMINI_API_KEY
          },
          body: JSON.stringify({
            systemInstruction: {
              parts: [{ text: SITE_SYSTEM_INSTRUCTION }]
            },
            contents: [
              {
                role: "user",
                parts: [{ text: question }]
              }
            ],
            generationConfig: {
              temperature: 0.3,
              maxOutputTokens: 320
            }
          })
        });

        if (res.status === 429) {
          return jsonResponse(
            { error: "Assistant is rate-limited right now. Please try again shortly." },
            429,
            { ...cors, "Cache-Control": "no-store" }
          );
        }

        if (!res.ok) {
          return jsonResponse(
            { error: "Assistant upstream error. Please try again later." },
            502,
            { ...cors, "Cache-Control": "no-store" }
          );
        }

        const payload = await res.json();
        const parts = payload?.candidates?.[0]?.content?.parts;
        const answer = Array.isArray(parts)
          ? parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join("").trim()
          : "";

        if (!answer) {
          return jsonResponse(
            { error: "Assistant returned an empty response." },
            502,
            { ...cors, "Cache-Control": "no-store" }
          );
        }

        await env.STATUS_KV.put(dayKey, String(usedToday + 1), { expirationTtl: 90000 });

        if (sessionKvKey) {
          if (nextRemaining > 0) {
            const ttlLeft = Math.max(60, Math.ceil((nextExpiresAt - Date.now()) / 1000));
            await env.STATUS_KV.put(
              sessionKvKey,
              JSON.stringify({ remaining: nextRemaining, expiresAt: nextExpiresAt }),
              { expirationTtl: ttlLeft }
            );
          } else {
            await env.STATUS_KV.delete(sessionKvKey);
          }
        }

        return jsonResponse(
          {
            answer,
            model,
            sessionToken: nextRemaining > 0 ? activeSessionToken : null,
            remaining: nextRemaining,
            expiresAt: nextRemaining > 0 ? nextExpiresAt : null
          },
          200,
          { ...cors, "Cache-Control": "no-store" }
        );
      } catch {
        return jsonResponse(
          { error: "Assistant request failed. Please try again later." },
          502,
          { ...cors, "Cache-Control": "no-store" }
        );
      }
    }

    // POST /recollection/fragment — Sign a collected memory fragment receipt
    if (url.pathname === "/recollection/fragment") {
      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405, cors);
      }
      const origin = request.headers.get("Origin") || "";
      if (origin && !isAllowedOrigin(origin)) {
        return jsonResponse({ error: "Origin not allowed" }, 403, cors);
      }
      const secret = env.RECOLLECTION_SECRET || env.STATUS_TOKEN;
      if (!secret) {
        return jsonResponse({ error: "Recollection service unavailable" }, 503, { ...cors, "Cache-Control": "no-store" });
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, 400, cors);
      }
      const visitorId = typeof body?.visitorId === "string" ? body.visitorId.trim() : "";
      const fragment = typeof body?.fragment === "string" ? body.fragment.trim() : "";
      if (!VISITOR_ID_RE.test(visitorId) || !RECOLLECTION_FRAGMENTS.has(fragment)) {
        return jsonResponse({ error: "Invalid visitorId or fragment" }, 400, cors);
      }
      const receipt = await signRecollectionReceipt(secret, visitorId, fragment, Date.now());
      return jsonResponse({ ok: true, receipt }, 200, { ...cors, "Cache-Control": "no-store" });
    }

    // POST/PUT /recollection/letter — Verify 5 signed fragment receipts and return letter from KV (or admin PUT)
    if (url.pathname === "/recollection/letter") {
      if (request.method === "PUT") {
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
        if (!body || typeof body !== "object" || !body.en || !body.zh || !body.ja) {
          return jsonResponse({ error: "Body must include en, zh, and ja letter objects" }, 400, cors);
        }
        await env.STATUS_KV.put(RECOLLECTION_LETTER_KEY, JSON.stringify({
          en: body.en,
          zh: body.zh,
          ja: body.ja,
          updatedAt: new Date().toISOString()
        }));
        return jsonResponse({ ok: true }, 200, { ...cors, "Cache-Control": "no-store" });
      }

      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405, cors);
      }
      const origin = request.headers.get("Origin") || "";
      if (origin && !isAllowedOrigin(origin)) {
        return jsonResponse({ error: "Origin not allowed" }, 403, cors);
      }
      const secret = env.RECOLLECTION_SECRET || env.STATUS_TOKEN;
      if (!secret) {
        return jsonResponse({ error: "Recollection service unavailable" }, 503, { ...cors, "Cache-Control": "no-store" });
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, 400, cors);
      }
      const visitorId = typeof body?.visitorId === "string" ? body.visitorId.trim() : "";
      const lang = ["en", "zh", "ja"].includes(body?.lang) ? body.lang : "en";
      const receipts = Array.isArray(body?.receipts) ? body.receipts : [];
      if (!VISITOR_ID_RE.test(visitorId) || receipts.length < RECOLLECTION_FRAGMENTS.size) {
        return jsonResponse({ error: "Incomplete memory credentials" }, 403, { ...cors, "Cache-Control": "no-store" });
      }
      const verified = new Set();
      for (const r of receipts.slice(0, 10)) {
        if (await verifyRecollectionReceipt(secret, visitorId, r)) {
          verified.add(r.f);
        }
      }
      if (verified.size < RECOLLECTION_FRAGMENTS.size) {
        return jsonResponse({ error: "Invalid memory credentials" }, 403, { ...cors, "Cache-Control": "no-store" });
      }
      const rawLetter = await env.STATUS_KV.get(RECOLLECTION_LETTER_KEY);
      if (!rawLetter) {
        return jsonResponse({ error: "Memory archive not initialized" }, 503, { ...cors, "Cache-Control": "no-store" });
      }
      let parsed;
      try {
        parsed = JSON.parse(rawLetter);
      } catch {
        return jsonResponse({ error: "Corrupted memory archive" }, 500, { ...cors, "Cache-Control": "no-store" });
      }
      const localized = parsed[lang] || parsed.en;
      if (!localized || !Array.isArray(localized.paragraphs)) {
        return jsonResponse({ error: "Memory archive missing language entry" }, 500, { ...cors, "Cache-Control": "no-store" });
      }
      return jsonResponse({ ok: true, lang, letter: localized }, 200, { ...cors, "Cache-Control": "no-store" });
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
