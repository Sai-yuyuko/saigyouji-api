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

test("POST /ask validates passToken, mints 5-question sessionToken, and enforces daily KV cap", async () => {
  const env = { ...createMockEnv(), GEMINI_API_KEY: "test-gemini-key", ASK_DAILY_LIMIT: "2" };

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

  let verifyCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/api/captcha/validate-pass")) {
      verifyCalls += 1;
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
    // 1st question uses passToken -> mints sessionToken with remaining = 4
    const first = await worker.fetch(
      new Request("https://api.example.com/ask", {
        method: "POST",
        headers: { Origin: "https://saigyouji.me", "Content-Type": "application/json" },
        body: JSON.stringify({ question: "What is ArcSF?", passToken: "valid-once-token" })
      }),
      env
    );
    assert.equal(first.status, 200);
    const firstData = await first.json();
    assert.match(firstData.answer, /ArcSF/);
    assert.ok(typeof firstData.sessionToken === "string" && firstData.sessionToken.length > 10);
    assert.equal(firstData.remaining, 4);
    assert.equal(verifyCalls, 1);

    // 2nd question reuses sessionToken -> skips captcha, remaining becomes 3
    const second = await worker.fetch(
      new Request("https://api.example.com/ask", {
        method: "POST",
        headers: { Origin: "https://saigyouji.me", "Content-Type": "application/json" },
        body: JSON.stringify({ question: "Follow-up question", sessionToken: firstData.sessionToken })
      }),
      env
    );
    assert.equal(second.status, 200);
    const secondData = await second.json();
    assert.equal(secondData.remaining, 3);
    assert.equal(verifyCalls, 1);

    // 3rd question hits daily cap -> 429
    const third = await worker.fetch(
      new Request("https://api.example.com/ask", {
        method: "POST",
        headers: { Origin: "https://saigyouji.me", "Content-Type": "application/json" },
        body: JSON.stringify({ question: "Third question", sessionToken: firstData.sessionToken })
      }),
      env
    );
    assert.equal(third.status, 429);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Recollection endpoints sign 5 fragment receipts, reject forged credentials, and serve letter from KV", async () => {
  const env = createMockEnv();
  const sampleLetter = {
    en: { salutation: "To traveler", paragraphs: ["Hello."], signature: "— UUZ" },
    zh: { salutation: "致旅人", paragraphs: ["你好。"], signature: "—— UUZ" },
    ja: { salutation: "旅人へ", paragraphs: ["こんにちは。"], signature: "—— UUZ" }
  };

  // Unauthorized PUT -> 401
  const unauthPut = await worker.fetch(
    new Request("https://api.example.com/recollection/letter", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(sampleLetter)
    }),
    env
  );
  assert.equal(unauthPut.status, 401);

  // Authorized PUT stores letter in KV
  const okPut = await worker.fetch(
    new Request("https://api.example.com/recollection/letter", {
      method: "PUT",
      headers: { Authorization: "Bearer test-secret-token", "Content-Type": "application/json" },
      body: JSON.stringify(sampleLetter)
    }),
    env
  );
  assert.equal(okPut.status, 200);

  // Sign all 5 fragments for one visitorId
  const visitorId = "visitor_test_12345";
  const fragments = ["origin", "creation", "melody", "journey", "time"];
  const receipts = [];
  for (const fragment of fragments) {
    const res = await worker.fetch(
      new Request("https://api.example.com/recollection/fragment", {
        method: "POST",
        headers: { Origin: "https://saigyouji.me", "Content-Type": "application/json" },
        body: JSON.stringify({ visitorId, fragment })
      }),
      env
    );
    assert.equal(res.status, 200);
    const data = await res.json();
    receipts.push(data.receipt);
  }

  // Forged signature -> 403
  const forged = receipts.map((r, i) => (i === 0 ? { ...r, sig: "0".repeat(64) } : r));
  const forgedRes = await worker.fetch(
    new Request("https://api.example.com/recollection/letter", {
      method: "POST",
      headers: { Origin: "https://saigyouji.me", "Content-Type": "application/json" },
      body: JSON.stringify({ visitorId, lang: "zh", receipts: forged })
    }),
    env
  );
  assert.equal(forgedRes.status, 403);

  // Valid 5 receipts -> 200 with localized letter
  const validRes = await worker.fetch(
    new Request("https://api.example.com/recollection/letter", {
      method: "POST",
      headers: { Origin: "https://saigyouji.me", "Content-Type": "application/json" },
      body: JSON.stringify({ visitorId, lang: "zh", receipts })
    }),
    env
  );
  assert.equal(validRes.status, 200);
  const validData = await validRes.json();
  assert.equal(validData.letter.salutation, "致旅人");
  assert.deepEqual(validData.letter.paragraphs, ["你好。"]);
});
