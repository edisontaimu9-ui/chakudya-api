import { test } from "node:test";
import assert from "node:assert/strict";
import { handleSignupWebhook, notifySignup, parseSignup } from "../src/signupNotify.js";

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
const ENV = (extra = {}) => ({ TELEGRAM_BOT_TOKEN: "123456:ABCdef_ghiJKLmno-pqrSTUvwx_yz0123456", TELEGRAM_CHAT_ID: "-1001", RATE_LIMIT_KV: fakeKv(), SIGNUP_WEBHOOK_SECRET: "s3cret", ...extra });
const helpers = {
  success: (data, extras = {}) => ({ status: 200, body: { status: "success", data, ...extras } }),
  err: (message, status = 400) => ({ status, body: { status: "error", message } }),
};
const payload = (over = {}) => ({
  type: "INSERT", schema: "auth", table: "users", old_record: null,
  record: { id: "5b1f0c1e-1111-2222-3333-444455556666", email: "dev@example.com", raw_app_meta_data: { provider: "google" }, email_confirmed_at: "2026-10-27T10:00:00Z", ...over },
});
const req = (body, secret = "s3cret", method = "POST") =>
  new Request("https://x.test/hooks/signup", { method, headers: { "x-webhook-secret": secret, "Content-Type": "application/json" }, body: method === "POST" ? JSON.stringify(body) : undefined });
function ctx() { const p = []; return { p, waitUntil: (x) => p.push(x) }; }

test("parseSignup keeps only provider and confirmed, and ignores other events", () => {
  assert.deepEqual(parseSignup(payload()), { userRef: "5b1f0c1e-1111-2222-3333-444455556666", provider: "google", confirmed: true });
  assert.equal(parseSignup({ ...payload(), type: "UPDATE" }), null);
  assert.equal(parseSignup({ ...payload(), table: "identities" }), null);
  assert.equal(parseSignup(null), null);
  assert.equal(parseSignup(payload({ raw_app_meta_data: undefined, email_confirmed_at: null })).provider, "email");
});

test("a valid sign-up sends one Telegram message with method and confirmed, and never the email or id", async () => {
  const t = tg(); const env = ENV(); const c = ctx();
  try {
    const res = await handleSignupWebhook(req(payload()), env, c, helpers);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.notified, true);
    await Promise.all(c.p);
    // The same hook also sends the welcome email. With no Gmail configured (as in this test) it reports the skipped email to Telegram
    // as a separate alert (v1.76.0), so the sign-up notice is checked on its own: exactly one, and nothing sent ever carries the email or id.
    const signup = t.calls.filter((m) => /New developer sign-up/.test(m.text));
    assert.equal(signup.length, 1);
    assert.match(signup[0].text, /method:<\/b> google/);
    assert.match(signup[0].text, /confirmed:<\/b> yes/);
    const others = t.calls.filter((m) => !/New developer sign-up/.test(m.text));
    assert.ok(others.every((m) => /Developer email not sent/.test(m.text) && /reason:<\/b> not_configured/.test(m.text)), "the only other message is the skipped-welcome-email alert");
    for (const m of t.calls) assert.doesNotMatch(m.text, /dev@example|5b1f0c1e|uuid/);
  } finally { t.restore(); }
});

test("the same user is announced once", async () => {
  const t = tg(); const env = ENV();
  try {
    assert.equal((await notifySignup(env, parseSignup(payload()))).sent, true);
    assert.equal((await notifySignup(env, parseSignup(payload()))).reason, "duplicate");
    assert.equal(t.calls.length, 1);
  } finally { t.restore(); }
});

test("wrong secret is 401, missing secret config is 503, wrong method is 405, nothing is sent", async () => {
  const t = tg(); const c = ctx();
  try {
    assert.equal((await handleSignupWebhook(req(payload(), "nope"), ENV(), c, helpers)).status, 401);
    assert.equal((await handleSignupWebhook(req(payload(), ""), ENV(), c, helpers)).status, 401);
    assert.equal((await handleSignupWebhook(req(payload()), ENV({ SIGNUP_WEBHOOK_SECRET: undefined }), c, helpers)).status, 503);
    assert.equal((await handleSignupWebhook(req(null, "s3cret", "GET"), ENV(), c, helpers)).status, 405);
    await Promise.all(c.p);
    assert.equal(t.calls.length, 0);
  } finally { t.restore(); }
});

test("non sign-up events and bad bodies are answered without sending", async () => {
  const t = tg(); const c = ctx();
  try {
    const ignored = await handleSignupWebhook(req({ ...payload(), type: "DELETE" }), ENV(), c, helpers);
    assert.equal(ignored.status, 200);
    assert.equal(ignored.body.data.notified, false);
    const bad = await handleSignupWebhook(new Request("https://x.test/hooks/signup", { method: "POST", headers: { "x-webhook-secret": "s3cret" }, body: "not json" }), ENV(), c, helpers);
    assert.equal(bad.status, 400);
    await Promise.all(c.p);
    assert.equal(t.calls.length, 0);
  } finally { t.restore(); }
});

test("unconfigured Telegram never throws", async () => {
  assert.equal((await notifySignup({}, { userRef: "u1" })).reason, "not_configured");
  assert.equal((await notifySignup(ENV(), {})).reason, "no_user");
});
