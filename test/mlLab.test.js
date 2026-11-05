import { test } from "node:test";
import assert from "node:assert/strict";
import { handleMlLab, handleMlLabWebhook, signEvent, validateCases, labBase, mlLabConfigured, CONTRACT } from "../src/mlLab.js";

const SECRET = "w".repeat(40);
const helpers = {
  success: (data, extras = {}) => ({ status: 200, body: { status: "success", data, ...extras } }),
  err: (message, status = 400) => ({ status, body: { status: "error", message } }),
  json: (body, status = 200, headers = {}) => ({ status, body, headers }),
  parseBody: async (req) => { try { return await req.json(); } catch (_) { return null; } },
};
function kv() { const m = new Map(); return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, list: async ({ prefix }) => ({ keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }) }; }
const ENV = (extra = {}) => ({ ML_LAB_URL: "https://ml.example", ML_LAB_KEY: "cnrml_test_key", ML_LAB_WEBHOOK_SECRET: SECRET, RATE_LIMIT_KV: kv(), ...extra });
const reply = (status, data, headers = {}) => ({ status, json: async () => data, headers: { get: (k) => headers[k] ?? null } });
const req = (method, path, body, headers = {}) => new Request("https://cnr.test" + path, { method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const CASE = { case_ref: "cnr-8f3a21", features: { age_months: 20, weight_kg: 6.1 } };

test("configuration and address checks", () => {
  assert.equal(mlLabConfigured({}), false);
  assert.equal(mlLabConfigured(ENV()), true);
  assert.equal(labBase({ ML_LAB_URL: "https://ml.example/path?x=1" }), "https://ml.example");
  assert.equal(labBase({ ML_LAB_URL: "http://ml.example" }), null);            // plain http only for local development
  assert.equal(labBase({ ML_LAB_URL: "http://localhost:8000" }), "http://localhost:8000");
  assert.equal(labBase({ ML_LAB_URL: "https://u:p@ml.example" }), null);
});

test("case validation: opaque references only, measurements only, no duplicates", () => {
  assert.deepEqual(validateCases({ cases: [CASE] }).cases, [CASE]);
  for (const bad of [null, {}, { cases: [] }, { cases: [{ case_ref: "a@b.com", features: { a: 1 } }] }, { cases: [{ case_ref: "0999123456", features: { a: 1 } }] },
    { cases: [{ case_ref: "has space", features: { a: 1 } }] }, { cases: [{ case_ref: "x", features: {} }] }, { cases: [{ case_ref: "x" }] },
    { cases: [{ case_ref: "x", features: { a: 1 } }, { case_ref: "x", features: { a: 2 } }] }, { cases: Array.from({ length: 51 }, (_, i) => ({ case_ref: `c${i}`, features: { a: 1 } })) }]) {
    assert.ok(validateCases(bad).error, JSON.stringify(bad).slice(0, 60));
  }
});

test("assess forwards cases with the service key and correlation id, and relays the estimate untouched", async () => {
  let seen;
  const lab = reply(200, { contract: CONTRACT, decision_support_only: true, safety_notice: "never confirmed diagnoses", results: [{ case_ref: "cnr-8f3a21", kind: "risk_estimate" }] });
  const res = await handleMlLab(req("POST", "/ml/assess/child-malnutrition-risk", { cases: [CASE] }, { "x-request-id": "cnr-req-1" }), ENV(), "assess", "child-malnutrition-risk", helpers,
    async (url, init) => { seen = { url, init }; return lab; });
  assert.equal(res.status, 200);
  assert.equal(seen.url, "https://ml.example/v1/integration/cnr/assess/child-malnutrition-risk");
  assert.equal(seen.init.headers["X-API-Key"], "cnrml_test_key");
  assert.equal(seen.init.headers["X-Request-Id"], "cnr-req-1");
  assert.deepEqual(JSON.parse(seen.init.body), { cases: [CASE] });
  assert.equal(res.body.data.decision_support_only, true);
  assert.match(res.body.message, /not diagnoses/);
});

test("assess refuses bad input before calling the lab, and ignores a malformed correlation id", async () => {
  let calls = 0;
  const f = async () => { calls++; return reply(200, {}); };
  assert.equal((await handleMlLab(req("POST", "/ml/assess/x", { cases: [{ case_ref: "a@b.com", features: { a: 1 } }] }), ENV(), "assess", "x", helpers, f)).status, 400);
  assert.equal((await handleMlLab(req("POST", "/ml/assess/Bad_Slug", { cases: [CASE] }), ENV(), "assess", "Bad_Slug", helpers, f)).status, 400);
  assert.equal((await handleMlLab(req("GET", "/ml/assess/x"), ENV(), "assess", "x", helpers, f)).status, 405);
  assert.equal(calls, 0);
  let hdr;
  await handleMlLab(req("POST", "/ml/assess/x", { cases: [CASE] }, { "x-request-id": "bad id!" }), ENV(), "assess", "x", helpers, async (u, i) => { hdr = i.headers; return reply(200, {}); });
  assert.equal(hdr["X-Request-Id"], undefined);
});

test("lab errors are relayed safely", async () => {
  const run = (r) => handleMlLab(req("POST", "/ml/assess/x", { cases: [CASE] }), ENV(), "assess", "x", helpers, async () => r);
  const none = await run(reply(409, { detail: "No approved model is deployed for this target, so no prediction can be made." }));
  assert.equal(none.status, 409); assert.match(none.body.message, /No approved model/);
  assert.equal((await run(reply(422, { detail: "Record 1: 'age' must be a number." }))).status, 422);
  const limited = await run(reply(429, { detail: "Too many prediction requests." }, { "Retry-After": "12" }));
  assert.equal(limited.status, 429); assert.equal(limited.headers["Retry-After"], "12");
  const badKey = await run(reply(401, { detail: "Missing or invalid API key." }));
  assert.equal(badKey.status, 502); assert.match(badKey.body.message, /ML_LAB_KEY/);                 // our configuration problem, not the caller's
  assert.equal((await run(reply(503, { detail: "paused" }))).status, 502);
  const down = await handleMlLab(req("POST", "/ml/assess/x", { cases: [CASE] }), ENV(), "assess", "x", helpers, async () => { throw new Error("boom"); });
  assert.equal(down.status, 502); assert.match(down.body.message, /unreachable/);
  assert.ok(!JSON.stringify(down.body).includes("boom"));
});

test("not configured is a clear 503", async () => {
  const res = await handleMlLab(req("GET", "/ml/status"), {}, "status", null, helpers, async () => reply(200, {}));
  assert.equal(res.status, 503);
});

test("status combines lab health, key check, deployed models and last events", async () => {
  const env = ENV();
  env.RATE_LIMIT_KV.m.set("mllab:model:child-malnutrition-risk", JSON.stringify({ event: "model.deployed", version: 2, at: "2026-11-05T10:00:00Z" }));
  const f = async (url) => url.endsWith("/health") ? reply(200, { status: "ok" }) : reply(200, { models: [{ slug: "child-malnutrition-risk", version: 2, available: true }] });
  const res = await handleMlLab(req("GET", "/ml/status"), env, "status", null, helpers, f);
  assert.equal(res.body.data.lab_reachable, true); assert.equal(res.body.data.key_accepted, true);
  assert.deepEqual(res.body.data.deployed_models, [{ slug: "child-malnutrition-risk", version: 2, available: true }]);
  assert.equal(res.body.data.last_events["child-malnutrition-risk"].event, "model.deployed");
  assert.equal(res.body.data.webhook_secret_configured, true);
  assert.ok(!JSON.stringify(res.body).includes("cnrml_test_key"));
});

// ─── webhook ────────────────────────────────────────────────────────────────

const NOW = 1_800_000_000_000;
const EVENT = (over = {}) => ({ event_id: "a".repeat(32), event: "model.deployed", occurred_at: "2026-11-05T10:00:00Z", contract: CONTRACT, model: { slug: "child-malnutrition-risk", version: 2, version_id: 9 }, detail: {}, ...over });
async function hook(body, { env = ENV(), ts = String(NOW / 1000), secret = SECRET, tamper = false, sig } = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const signature = sig ?? await signEvent(secret, ts, raw);
  const r = new Request("https://cnr.test/hooks/ml-lab", { method: "POST", headers: { "x-ml-lab-timestamp": ts, "x-ml-lab-signature": signature }, body: tamper ? raw + " " : raw });
  const waits = [];
  const res = await handleMlLabWebhook(r, env, { waitUntil: (p) => waits.push(p) }, helpers, NOW);
  return { res, env, waits };
}

test("a valid signed event is accepted, remembered and notified once", async () => {
  const tg = []; const orig = globalThis.fetch;
  globalThis.fetch = async (u, i) => { tg.push(JSON.parse(i.body)); return { ok: true }; };
  try {
    const env = ENV({ TELEGRAM_BOT_TOKEN: "123456:ABCdef_ghiJKLmno-pqrSTUvwx_yz0123456", TELEGRAM_CHAT_ID: "-1001" });
    const { res, waits } = await hook(EVENT(), { env });
    await Promise.all(waits);
    assert.equal(res.status, 200); assert.equal(res.body.data.received, true);
    assert.equal(JSON.parse(env.RATE_LIMIT_KV.m.get("mllab:model:child-malnutrition-risk")).event, "model.deployed");
    assert.equal(tg.length, 1);
    const again = await hook(EVENT(), { env });
    assert.equal(again.res.body.data.duplicate, true);                              // the same event_id is not processed twice
  } finally { globalThis.fetch = orig; }
});

test("forged, stale, tampered or unsigned events are rejected before parsing", async () => {
  assert.equal((await hook(EVENT(), { secret: "x".repeat(40) })).res.status, 401);
  assert.equal((await hook(EVENT(), { tamper: true })).res.status, 401);
  assert.equal((await hook(EVENT(), { sig: "sha256=00" })).res.status, 401);
  assert.equal((await hook(EVENT(), { ts: String(NOW / 1000 - 301) })).res.status, 401);          // outside the five-minute window
  assert.equal((await hook(EVENT(), { ts: "abc" })).res.status, 401);
  const noHeaders = await handleMlLabWebhook(new Request("https://cnr.test/hooks/ml-lab", { method: "POST", body: "{}" }), ENV(), {}, helpers, NOW);
  assert.equal(noHeaders.status, 401);
  assert.equal((await handleMlLabWebhook(new Request("https://cnr.test/hooks/ml-lab"), ENV(), {}, helpers, NOW)).status, 405);
});

test("a timestamp from another request cannot be reused with a new body", async () => {
  const ts = String(NOW / 1000);
  const oldSig = await signEvent(SECRET, ts, JSON.stringify(EVENT()));
  assert.equal((await hook(EVENT({ event: "model.retired" }), { sig: oldSig })).res.status, 401);
});

test("an unconfigured secret fails closed, and bad events are refused after a valid signature", async () => {
  assert.equal((await hook(EVENT(), { env: ENV({ ML_LAB_WEBHOOK_SECRET: "" }) })).res.status, 503);
  assert.equal((await hook(EVENT(), { env: ENV({ ML_LAB_WEBHOOK_SECRET: "short" }) })).res.status, 503);
  for (const bad of [EVENT({ event: "model.exploded" }), EVENT({ model: { slug: "Bad Slug", version: 1 } }), EVENT({ model: { slug: "ok", version: 0 } }), EVENT({ event_id: "not hex!" })]) {
    assert.equal((await hook(bad)).res.status, 400);
  }
  assert.equal((await hook("not json")).res.status, 400);
  assert.equal((await hook("x".repeat(17 * 1024))).res.status, 413);
});

test("a storage failure does not make the lab retry forever", async () => {
  const env = ENV(); env.RATE_LIMIT_KV = { get: async () => { throw new Error("kv down"); }, put: async () => { throw new Error("kv down"); } };
  assert.equal((await hook(EVENT(), { env })).res.status, 200);
});
