import { test } from "node:test";
import assert from "node:assert/strict";
import { notify, scrub, safeFields, formatMessage, isSensitiveKey, telegramConfigured } from "../src/notify.js";
import { checkVerdictFlip } from "../src/healthAlert.js";

function fakeKv() {
  const m = new Map();
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } };
}
function tgFetch(ok = true) {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok }; };
  return { calls, fn };
}
const ENV = () => ({ TELEGRAM_BOT_TOKEN: "123456:ABCdef_ghiJKLmno-pqrSTUvwx_yz0123456", TELEGRAM_CHAT_ID: "-100123", RATE_LIMIT_KV: fakeKv() });

test("does nothing unless both Telegram secrets are set", async () => {
  const t = tgFetch();
  assert.equal(telegramConfigured({ TELEGRAM_BOT_TOKEN: "x" }), false);
  assert.deepEqual(await notify({ TELEGRAM_BOT_TOKEN: "x" }, "food.submitted", {}, { fetchImpl: t.fn }), { sent: false, reason: "not_configured" });
  assert.equal(t.calls.length, 0);
});

test("sends one message with title, details and a CAT timestamp", async () => {
  const t = tgFetch(); const env = ENV();
  const r = await notify(env, "food.submitted", { product: "Maize flour", source: "scan", id: 42 }, { at: "2026-10-27T14:05:09.000Z", fetchImpl: t.fn });
  assert.equal(r.sent, true);
  assert.match(t.calls[0].url, /^https:\/\/api\.telegram\.org\/bot123456:.+\/sendMessage$/);
  const b = t.calls[0].body;
  assert.equal(b.chat_id, "-100123");
  assert.equal(b.parse_mode, "HTML");
  assert.match(b.text, /Food submitted for review/);
  assert.match(b.text, /<b>product:<\/b> Maize flour/);
  assert.match(b.text, /2026-10-27 16:05:09 CAT/);
  assert.doesNotMatch(b.text, /UTC/);
});

test("the same dedupe key is sent once, a different key is sent again", async () => {
  const t = tgFetch(); const env = ENV();
  const o = { dedupeKey: "food.submitted:42", fetchImpl: t.fn };
  assert.equal((await notify(env, "food.submitted", { id: 42 }, o)).sent, true);
  assert.deepEqual(await notify(env, "food.submitted", { id: 42 }, o), { sent: false, reason: "duplicate" });
  assert.equal((await notify(env, "food.submitted", { id: 43 }, { ...o, dedupeKey: "food.submitted:43" })).sent, true);
  assert.equal(t.calls.length, 2);
});

test("a failed send is not marked as sent, so the next try goes through", async () => {
  const env = ENV(); const bad = tgFetch(false); const good = tgFetch(true);
  const o = { dedupeKey: "k1" };
  assert.deepEqual(await notify(env, "api.error", {}, { ...o, fetchImpl: bad.fn }), { sent: false, reason: "send_failed" });
  assert.equal((await notify(env, "api.error", {}, { ...o, fetchImpl: good.fn })).sent, true);
});

test("a thrown fetch never throws out of notify", async () => {
  const r = await notify(ENV(), "api.error", {}, { fetchImpl: async () => { throw new Error("boom"); } });
  assert.equal(r.sent, false);
});

test("hourly cap holds back non-critical events, sends one notice, and critical events still go out", async () => {
  const t = tgFetch(); const env = { ...ENV(), TELEGRAM_MAX_PER_HOUR: "2" };
  const o = { fetchImpl: t.fn };
  await notify(env, "user.new", {}, o);
  await notify(env, "user.new", {}, o);
  assert.deepEqual(await notify(env, "user.new", {}, o), { sent: false, reason: "capped" });
  assert.deepEqual(await notify(env, "user.new", {}, o), { sent: false, reason: "capped" });
  assert.equal(t.calls.length, 3); // 2 alerts + 1 limit notice
  assert.match(t.calls[2].body.text, /Notification limit reached/);
  assert.equal((await notify(env, "system.down", {}, o)).sent, true);
});

test("sensitive field names are dropped and secrets are scrubbed from values", () => {
  for (const k of ["token", "api_key", "apiKey", "Authorization", "email", "ip", "client_ip", "request_body", "stack", "password", "cookie"]) {
    assert.equal(isSensitiveKey(k), true, k);
  }
  for (const k of ["id", "route", "status", "product", "reason", "request_id", "description"]) assert.equal(isSensitiveKey(k), false, k);

  const f = Object.fromEntries(safeFields({
    route: "POST /packaged/submit", email: "a@b.com", api_key: "abc", nested: { a: 1 }, status: 500,
    error: "fetch failed for https://x.supabase.co/rest/v1/t?apikey=abc&select=* with Bearer eyJhbGciOiJI.eyJzdWIiOiIx.sig from 41.70.12.9 by john@example.com",
    note: "key sk_live_abcdef123456 and 0123456789abcdef0123456789abcdef0123",
  }));
  assert.equal(f.email, undefined);
  assert.equal(f.api_key, undefined);
  assert.equal(f.nested, undefined);
  assert.equal(f.route, "POST /packaged/submit");
  assert.doesNotMatch(f.error, /apikey|eyJ|41\.70|john@/);
  assert.match(f.error, /\[ip\]/);
  assert.doesNotMatch(f.note, /abcdef123456|0123456789abcdef/);
});

test("clock times and UUIDs survive scrubbing", () => {
  assert.equal(scrub("since 2026-10-27T10:05:00.000Z"), "since 2026-10-27T10:05:00.000Z");
  assert.equal(scrub("req 3f2b8c1e-9a4d-4b7e-8c21-5d6e7f8a9b0c"), "req 3f2b8c1e-9a4d-4b7e-8c21-5d6e7f8a9b0c");
});

test("the bot token never appears in the message text and HTML is escaped", () => {
  const text = formatMessage("api.error", { error: "bad <b>x</b> 123456:ABCdef_ghiJKLmno-pqrSTUvwx_yz0123456" });
  assert.doesNotMatch(text, /123456:ABC/);
  assert.match(text, /&lt;b&gt;x&lt;\/b&gt;/);
});

test("health flips go to Telegram once per confirmed flip, with the webhook off", async () => {
  const t = tgFetch(); const kv = fakeKv();
  const env = { ...ENV(), RATE_LIMIT_KV: kv, ALERT_CONFIRM_CHECKS: "1" };
  const good = (at) => ({ at, status: "healthy", services: { supabase: { status: "ok" } } });
  const bad = (at) => ({ at, status: "degraded", services: { groq: { status: "error", detail: "Timed out" } } });
  await checkVerdictFlip(env, good("2026-10-27T10:00:00.000Z"), t.fn);
  assert.equal((await checkVerdictFlip(env, bad("2026-10-27T10:05:00.000Z"), t.fn)).alerted, "degraded");
  await checkVerdictFlip(env, bad("2026-10-27T10:10:00.000Z"), t.fn); // still degraded: no repeat
  assert.equal((await checkVerdictFlip(env, good("2026-10-27T10:15:00.000Z"), t.fn)).alerted, "recovered");
  assert.equal(t.calls.length, 2);
  assert.match(t.calls[0].body.text, /System degraded/);
  assert.match(t.calls[0].body.text, /groq \(Timed out\)/);
  assert.match(t.calls[1].body.text, /System recovered/);
  assert.match(t.calls[1].body.text, /downtime_min:<\/b> 10/);
});

test("a Telegram ALERT_WEBHOOK_URL is reused: no new secrets, and one flip is one message", async () => {
  const { parseTelegramUrl } = await import("../src/notify.js");
  const hookUrl = "https://api.telegram.org/bot123456:ABCdef_ghiJKLmno-pqrSTUvwx_yz0123456/sendMessage?chat_id=-100777";
  assert.deepEqual(parseTelegramUrl(hookUrl), { token: "123456:ABCdef_ghiJKLmno-pqrSTUvwx_yz0123456", chatId: "-100777" });
  assert.equal(parseTelegramUrl("https://hooks.example.com/x"), null);
  assert.equal(parseTelegramUrl("https://api.telegram.org/bot1:abc/sendMessage"), null); // no chat_id
  assert.equal(parseTelegramUrl("http://api.telegram.org/bot1:abc/sendMessage?chat_id=1"), null);

  const calls = [];
  const fn = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true }; };
  const kv = fakeKv();
  const env = { ALERT_WEBHOOK_URL: hookUrl, RATE_LIMIT_KV: kv, ALERT_CONFIRM_CHECKS: "1" };
  await checkVerdictFlip(env, { at: "2026-10-27T10:00:00.000Z", status: "healthy", services: {} }, fn);
  const r = await checkVerdictFlip(env, { at: "2026-10-27T10:05:00.000Z", status: "degraded", services: { cohere: { status: "error", detail: "HTTP 429" } } }, fn);
  assert.equal(r.alerted, "degraded");
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/sendMessage$/);
  assert.equal(calls[0].body.chat_id, "-100777");
  assert.match(calls[0].body.text, /cohere \(HTTP 429\)/);
});

test("ISO times in details are shown in CAT (UTC+2), including across midnight", () => {
  const f = Object.fromEntries(safeFields({ since: "2026-10-27T10:05:00.000Z", later: "2026-10-27T23:30:00Z" }));
  assert.equal(f.since, "2026-10-27 12:05:00 CAT");
  assert.equal(f.later, "2026-10-28 01:30:00 CAT");
});
