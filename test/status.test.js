import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

function createMockEnv(overrides = {}) {
  const store = new Map();
  return {
    STATUS_TOKEN: "test-secret-token",
    STATUS_KV: {
      async get(key) {
        return store.has(key) ? store.get(key).value : null;
      },
      async put(key, value, opts = {}) {
        store.set(key, { value, opts });
      },
      async delete(key) {
        store.delete(key);
      },
      _store: store
    },
    ...overrides
  };
}

test("OPTIONS /status returns 204 with allowed CORS origin", async () => {
  const env = createMockEnv();
  const req = new Request("https://api.example.com/status", {
    method: "OPTIONS",
    headers: { Origin: "https://saigyouji.me" }
  });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "https://saigyouji.me");
});

test("POST /status rejects missing or invalid bearer token with 401", async () => {
  const env = createMockEnv();
  const req = new Request("https://api.example.com/status", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
    body: JSON.stringify({ preset: "coffee" })
  });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 401);
});

test("POST /status rejects unknown preset with 400", async () => {
  const env = createMockEnv();
  const req = new Request("https://api.example.com/status", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer test-secret-token" },
    body: JSON.stringify({ preset: "invalid_value" })
  });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 400);
});

test("POST /status stores preset with clamped TTL and GET /status returns it", async () => {
  const env = createMockEnv();
  const postReq = new Request("https://api.example.com/status", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer test-secret-token" },
    body: JSON.stringify({ preset: "coffee", ttlMinutes: 90 })
  });
  const postRes = await worker.fetch(postReq, env);
  assert.equal(postRes.status, 200);
  const postBody = await postRes.json();
  assert.equal(postBody.ok, true);
  assert.equal(postBody.preset, "coffee");
  assert.equal(env.STATUS_KV._store.get("current_status").opts.expirationTtl, 5400);

  const getReq = new Request("https://api.example.com/status", { method: "GET" });
  const getRes = await worker.fetch(getReq, env);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get("Cache-Control"), "public, max-age=60");
  const getBody = await getRes.json();
  assert.equal(getBody.active, true);
  assert.equal(getBody.source, "manual");
  assert.equal(getBody.preset, "coffee");
});

test("POST /status with preset=clear deletes KV entry", async () => {
  const env = createMockEnv();
  await env.STATUS_KV.put("current_status", JSON.stringify({ preset: "coding", updatedAt: "2026-12-12T00:00:00Z" }));

  const req = new Request("https://api.example.com/status", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer test-secret-token" },
    body: JSON.stringify({ preset: "clear" })
  });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 200);
  assert.equal(await env.STATUS_KV.get("current_status"), null);
});

test("Unknown route returns 404", async () => {
  const env = createMockEnv();
  const req = new Request("https://api.example.com/unknown", { method: "GET" });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 404);
});

test("POST /releases is rejected with 405", async () => {
  const env = createMockEnv();
  const req = new Request("https://api.example.com/releases", { method: "POST" });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 405);
});

test("GET /version returns service and commit metadata", async () => {
  const env = createMockEnv({ DEPLOY_COMMIT: "abc1234", DEPLOY_TIME: "2026-12-13T00:00:00Z" });
  const req = new Request("https://api.example.com/version", { method: "GET" });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.service, "saigyouji-api");
  assert.equal(body.commit, "abc1234");
});

test("POST /views increments and GET /views reads aggregate counter", async () => {
  const env = createMockEnv();
  const postRes = await worker.fetch(new Request("https://api.example.com/views", { method: "POST" }), env);
  assert.equal(postRes.status, 200);
  assert.equal((await postRes.json()).views, 1);

  const getRes = await worker.fetch(new Request("https://api.example.com/views", { method: "GET" }), env);
  assert.equal(getRes.status, 200);
  assert.equal((await getRes.json()).views, 1);
});

test("POST /ask returns 503 when GEMINI_API_KEY is missing", async () => {
  const env = createMockEnv();
  const res = await worker.fetch(
    new Request("https://api.example.com/ask", {
      method: "POST",
      headers: { Origin: "https://saigyouji.me", "Content-Type": "application/json" },
      body: JSON.stringify({ question: "What is ArcSF?" })
    }),
    env
  );
  assert.equal(res.status, 503);
});

test("POST /ask rejects disallowed origin and oversized question", async () => {
  const env = { ...createMockEnv(), GEMINI_API_KEY: "test-gemini-key" };

  const badOrigin = await worker.fetch(
    new Request("https://api.example.com/ask", {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ question: "Hello" })
    }),
    env
  );
  assert.equal(badOrigin.status, 403);

  const tooLong = await worker.fetch(
    new Request("https://api.example.com/ask", {
      method: "POST",
      headers: { Origin: "https://saigyouji.me", "Content-Type": "application/json" },
      body: JSON.stringify({ question: "a".repeat(201) })
    }),
    env
  );
  assert.equal(tooLong.status, 400);
});

test("POST /ask requires valid AWMC-Verify passToken, calls Gemini, and enforces daily KV cap", async () => {
  const env = { ...createMockEnv(), GEMINI_API_KEY: "test-gemini-key", ASK_DAILY_LIMIT: "1" };

  // Missing passToken -> 403
  const missingToken = await worker.fetch(
    new Request("https://api.example.com/ask", {
      method: "POST",
      headers: { Origin: "https://saigyouji.me", "Content-Type": "application/json" },
      body: JSON.stringify({ question: "What is ArcSF?" })
    }),
    env
  );
  assert.equal(missingToken.status, 403);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/api/captcha/validate-pass")) {
      return new Response(JSON.stringify({ valid: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: "ArcSF is a local-first Arcaea tracker." }] } }]
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    const first = await worker.fetch(
      new Request("https://api.example.com/ask", {
        method: "POST",
        headers: { Origin: "https://saigyouji.me", "Content-Type": "application/json" },
        body: JSON.stringify({ question: "What is ArcSF?", passToken: "valid-once-token" })
      }),
      env
    );
    assert.equal(first.status, 200);
    const data = await first.json();
    assert.match(data.answer, /ArcSF/);

    const second = await worker.fetch(
      new Request("https://api.example.com/ask", {
        method: "POST",
        headers: { Origin: "https://saigyouji.me", "Content-Type": "application/json" },
        body: JSON.stringify({ question: "Second question", passToken: "valid-second-token" })
      }),
      env
    );
    assert.equal(second.status, 429);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
