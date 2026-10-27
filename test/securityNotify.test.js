import { test } from "node:test";
import assert from "node:assert/strict";
import { notifyAuthFailure, notifyAdminDenied, notifyRateLimited, clientTag } from "../src/securityNotify.js";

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
const ENV = (extra = {}) => ({
  TELEGRAM_BOT_TOKEN: "123456:ABCdef_ghiJKLmno-pqrSTUvwx_yz0123456", TELEGRAM_CHAT_ID: "-1001",
  ADMIN_API_KEY: "root-secret-value", RATE_LIMIT_KV: fakeKv(), ...extra,
});
const req = (ip = "41.70.12.9", path = "/admin/keys?token=abc", method = "GET") =>
  new Request(`https://api.example.com${path}`, { method, headers: { "CF-Connecting-IP": ip, Authorization: "Bearer SECRETTOKEN123" } });
const T0 = Date.parse("2026-10-27T08:00:00.000Z");
const MIN = 60000;

test("the client tag is stable, short, differs per IP, and is not the IP", async () => {
  const env = ENV();
  const a = await clientTag(env, req("41.70.12.9"));
  assert.match(a, /^[0-9a-f]{8}$/);
  assert.equal(a, await clientTag(env, req("41.70.12.9")));
  assert.notEqual(a, await clientTag(env, req("41.70.12.10")));
  assert.notEqual(a, await clientTag({ ...env, ADMIN_API_KEY: "other" }, req("41.70.12.9")));
});

test("failed authentication alerts once when one client reaches the threshold, not before and not again", async () => {
  const t = tg(); const env = ENV({ SECURITY_AUTH_FAIL_THRESHOLD: "5" });
  try {
    for (let i = 0; i < 4; i++) await notifyAuthFailure(env, req(), { now: T0 + i * 1000 });
    assert.equal(t.calls.length, 0);
    const r = await notifyAuthFailure(env, req(), { now: T0 + 5000 });
    assert.deepEqual([r.count, r.alerted], [5, true]);
    for (let i = 0; i < 10; i++) await notifyAuthFailure(env, req(), { now: T0 + 6000 + i * 1000 });
    assert.equal(t.calls.length, 1);
    const text = t.calls[0].text;
    assert.match(text, /Repeated failed authentication/);
    assert.match(text, /attempts:<\/b> 5/);
    assert.match(text, /GET \/admin\/keys/);
    assert.match(text, /CAT/);
    assert.doesNotMatch(text, /41\.70|SECRETTOKEN|token=abc|root-secret/);
  } finally { t.restore(); }
});

test("different clients are counted separately, and a new window starts a fresh count and can alert again", async () => {
  const t = tg(); const env = ENV({ SECURITY_AUTH_FAIL_THRESHOLD: "3" });
  try {
    for (let i = 0; i < 2; i++) { await notifyAuthFailure(env, req("1.1.1.1"), { now: T0 }); await notifyAuthFailure(env, req("2.2.2.2"), { now: T0 }); }
    assert.equal(t.calls.length, 0);
    for (let i = 0; i < 3; i++) await notifyAuthFailure(env, req("1.1.1.1"), { now: T0 + 30 * MIN + i });
    assert.equal(t.calls.length, 1);
    for (let i = 0; i < 3; i++) await notifyAuthFailure(env, req("1.1.1.1"), { now: T0 + 60 * MIN + i });
    assert.equal(t.calls.length, 2);
  } finally { t.restore(); }
});

test("a refused admin route alerts at once with role and label, then stays quiet for the same caller and route", async () => {
  const t = tg(); const env = ENV();
  try {
    const info = { role: "reviewer", required: "root", label: "Reviewer Grace" };
    assert.equal((await notifyAdminDenied(env, req("5.5.5.5", "/admin/keys/12"), info)).sent, true);
    assert.equal((await notifyAdminDenied(env, req("5.5.5.5", "/admin/keys/12"), info)).reason, "duplicate");
    assert.equal(t.calls.length, 1);
    const text = t.calls[0].text;
    assert.match(text, /Admin route denied/);
    assert.match(text, /role:<\/b> reviewer/);
    assert.match(text, /needed:<\/b> root/);
    assert.match(text, /Reviewer Grace/);
    assert.match(text, /\/admin\/keys\/:id/);
    assert.doesNotMatch(text, /5\.5\.5\.5|SECRETTOKEN/);
  } finally { t.restore(); }
});

test("rate limiting alerts only on repeats: per developer key when one was used, per client otherwise", async () => {
  const t = tg(); const env = ENV({ SECURITY_RATE_LIMIT_THRESHOLD: "4" });
  try {
    for (let i = 0; i < 3; i++) await notifyRateLimited(env, req("9.9.9.9", "/foods"), { now: T0 });
    assert.equal(t.calls.length, 0);
    await notifyRateLimited(env, req("9.9.9.9", "/foods"), { now: T0 });
    assert.equal(t.calls.length, 1);
    assert.match(t.calls[0].text, /who:<\/b> client [0-9a-f]{8}/);
    for (let i = 0; i < 4; i++) await notifyRateLimited(env, req("8.8.8.8", "/rag/ask", "POST"), { keyId: 12, now: T0 });
    assert.equal(t.calls.length, 2);
    assert.match(t.calls[1].text, /who:<\/b> developer key #12/);
    assert.match(t.calls[1].text, /POST \/rag\/ask/);
    assert.doesNotMatch(t.calls[1].text, /8\.8\.8\.8/);
  } finally { t.restore(); }
});

test("nothing is sent without KV or Telegram, and the functions never throw", async () => {
  const t = tg();
  try {
    const { RATE_LIMIT_KV, ...noKv } = ENV();
    assert.equal((await notifyAuthFailure(noKv, req())).reason, "no_kv");
    assert.equal((await notifyRateLimited({ RATE_LIMIT_KV: fakeKv() }, req())).alerted, false);
    assert.equal((await notifyAdminDenied({}, req(), {})).sent, false);
    assert.equal((await notifyAuthFailure(ENV(), null)).count >= 0, true);
    assert.equal(t.calls.length, 0);
  } finally { t.restore(); }
});
