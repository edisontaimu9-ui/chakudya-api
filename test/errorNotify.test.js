import { test } from "node:test";
import assert from "node:assert/strict";
import { notifyApiError, notifyUpstreamFailure, notifyGrouped } from "../src/errorNotify.js";
import { recordUpstreamFailure, trackedFetch, flushUpstreamFailures } from "../src/upstreamFailures.js";

function fakeKv() {
  const m = new Map();
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } };
}
function tg() {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push(JSON.parse(init.body)); return { ok: true }; };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}
const ENV = () => ({ TELEGRAM_BOT_TOKEN: "123456:ABCdef_ghiJKLmno-pqrSTUvwx_yz0123456", TELEGRAM_CHAT_ID: "-1001", RATE_LIMIT_KV: fakeKv() });
const T0 = Date.parse("2026-10-27T08:00:00.000Z");
const MIN = 60000;

test("the first 5xx alerts at once with a normalised route, status and request id; repeats are counted silently", async () => {
  const t = tg(); const env = ENV();
  try {
    const base = { method: "GET", path: "/foods/123", status: 500, requestId: "3f2b8c1e-9a4d-4b7e-8c21-5d6e7f8a9b0c" };
    assert.equal((await notifyApiError(env, { ...base, now: T0 })).sent, true);
    assert.deepEqual(await notifyApiError(env, { ...base, path: "/foods/456", now: T0 + MIN }), { sent: false, grouped: true, count: 1 });
    assert.deepEqual(await notifyApiError(env, { ...base, path: "/foods/789", now: T0 + 2 * MIN }), { sent: false, grouped: true, count: 2 });
    assert.equal(t.calls.length, 1);
    const text = t.calls[0].text;
    assert.match(text, /API error \(5xx\)/);
    assert.match(text, /GET \/foods\/:id/);
    assert.match(text, /status:<\/b> 500/);
    assert.match(text, /3f2b8c1e-9a4d-4b7e-8c21-5d6e7f8a9b0c/);
    assert.match(text, /CAT/);
  } finally { t.restore(); }
});

test("after the window the next failure sends one summary with the count, then the group restarts", async () => {
  const t = tg(); const env = ENV();
  try {
    const base = { method: "POST", path: "/rag/ask", status: 502 };
    await notifyApiError(env, { ...base, now: T0 });
    for (let i = 1; i <= 4; i++) await notifyApiError(env, { ...base, now: T0 + i * MIN });
    const r = await notifyApiError(env, { ...base, now: T0 + 16 * MIN });
    assert.equal(r.sent, true);
    assert.equal(r.count, 5);
    assert.equal(t.calls.length, 2);
    assert.match(t.calls[1].text, /repeats:<\/b> 5 more in the last 16 min/);
    assert.deepEqual(await notifyApiError(env, { ...base, now: T0 + 17 * MIN }), { sent: false, grouped: true, count: 1 });
    assert.equal(t.calls.length, 2);
  } finally { t.restore(); }
});

test("different routes and statuses are separate groups", async () => {
  const t = tg(); const env = ENV();
  try {
    await notifyApiError(env, { method: "GET", path: "/foods", status: 500, now: T0 });
    await notifyApiError(env, { method: "GET", path: "/foods", status: 503, now: T0 });
    await notifyApiError(env, { method: "POST", path: "/foods", status: 500, now: T0 });
    assert.equal(t.calls.length, 3);
  } finally { t.restore(); }
});

test("only 5xx notify; GET /health, OPTIONS and 4xx do not; without KV nothing is sent", async () => {
  const t = tg(); const env = ENV();
  try {
    assert.equal((await notifyApiError(env, { method: "GET", path: "/foods", status: 404 })).reason, "not_5xx");
    assert.equal((await notifyApiError(env, { method: "GET", path: "/foods", status: 429 })).reason, "not_5xx");
    assert.equal((await notifyApiError(env, { method: "GET", path: "/health", status: 503 })).reason, "excluded");
    assert.equal((await notifyApiError(env, { method: "OPTIONS", path: "/foods", status: 500 })).reason, "excluded");
    const { RATE_LIMIT_KV, ...noKv } = env;
    assert.equal((await notifyApiError(noKv, { method: "GET", path: "/foods", status: 500 })).reason, "no_kv");
    assert.equal(t.calls.length, 0);
  } finally { t.restore(); }
});

test("a failed send leaves no group state, so the next failure alerts again", async () => {
  const env = ENV(); const orig = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: false });
    assert.equal((await notifyGrouped(env, "api.error", "s1", { route: "GET /x" }, { windowS: 900, now: T0 })).sent, false);
    const calls = [];
    globalThis.fetch = async (u, init) => { calls.push(JSON.parse(init.body)); return { ok: true }; };
    assert.equal((await notifyGrouped(env, "api.error", "s1", { route: "GET /x" }, { windowS: 900, now: T0 + 2 * MIN })).sent, true);
    assert.equal(calls.length, 1);
  } finally { globalThis.fetch = orig; }
});

test("upstream failures alert once per service per window, with a safe reason and no URL or key", async () => {
  const t = tg(); const env = ENV();
  try {
    await notifyUpstreamFailure(env, { service: "cohere", detail: "HTTP 429", now: T0 });
    await notifyUpstreamFailure(env, { service: "cohere", detail: "HTTP 429", now: T0 + MIN });
    await notifyUpstreamFailure(env, { service: "groq", detail: "network error or timeout", now: T0 + MIN });
    assert.equal(t.calls.length, 2);
    assert.match(t.calls[0].text, /Upstream service failing/);
    assert.match(t.calls[0].text, /service:<\/b> cohere/);
    assert.match(t.calls[0].text, /detail:<\/b> HTTP 429/);
    assert.match(t.calls[1].text, /service:<\/b> groq/);
  } finally { t.restore(); }
});

test("trackedFetch and recordUpstreamFailure feed the alert even when counter storage is off", async () => {
  const t = tg(); const env = ENV();
  try {
    const res = await trackedFetch(env, "usda", "https://api.nal.usda.gov/x?api_key=SECRET", {}, async () => ({ ok: false, status: 503 }));
    assert.equal(res.status, 503);
    recordUpstreamFailure(env, "notaservice", "x");
    await flushUpstreamFailures();
    assert.equal(t.calls.length, 1);
    assert.match(t.calls[0].text, /service:<\/b> usda/);
    assert.match(t.calls[0].text, /HTTP 503/);
    assert.doesNotMatch(t.calls[0].text, /SECRET|api_key|nal\.usda/);
  } finally { t.restore(); }
});
