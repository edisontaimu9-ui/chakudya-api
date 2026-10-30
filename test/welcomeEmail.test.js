import { test } from "node:test";
import assert from "node:assert/strict";
import {
  emailEnabled, isValidEmail, cleanLine, fallbackCopy, buildCopyMessages, parseCopyReply, generateCopy,
  composeBody, buildRawMessage, sendDeveloperEmail,
} from "../src/welcomeEmail.js";
import { handleSignupWebhook, parseConfirmedAccount } from "../src/signupNotify.js";

function fakeKv() {
  const m = new Map();
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } };
}
const ENV = (extra = {}) => ({
  GMAIL_CLIENT_ID: "cid", GMAIL_CLIENT_SECRET: "csecret", GMAIL_REFRESH_TOKEN: "rtoken", GROQ_API_KEY: "gk",
  RATE_LIMIT_KV: fakeKv(), ...extra,
});
const decodeRaw = (raw) => Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
const groqReply = (obj) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: typeof obj === "string" ? obj : JSON.stringify(obj) } }] }) });

/** A fetch that answers Groq, the Google token endpoint and the Gmail send endpoint, and records what it was asked. */
function router({ groq = () => groqReply({ subject: "Welcome aboard, developer", opening: "Thank you for joining us. We are glad to have you building with Malawi's food data." }), gmail = () => ({ ok: true, status: 200, json: async () => ({ id: "m1" }) }), token = () => ({ ok: true, status: 200, json: async () => ({ access_token: "at-1" }) }) } = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("api.groq.com")) return groq(init);
    if (String(url).includes("oauth2.googleapis.com")) return token(init);
    if (String(url).includes("gmail.googleapis.com")) return gmail(init);
    throw new Error("unexpected url " + url);
  };
  fn.calls = calls;
  return fn;
}

test("emailEnabled needs all three Gmail secrets and can be switched off", () => {
  assert.equal(emailEnabled(ENV()), true);
  assert.equal(emailEnabled(ENV({ GMAIL_REFRESH_TOKEN: undefined })), false);
  assert.equal(emailEnabled(ENV({ EMAIL_NOTIFY: "false" })), false);
  assert.equal(emailEnabled({}), false);
});

test("address and header cleaning stop header injection", () => {
  assert.equal(isValidEmail("dev@example.com"), true);
  assert.equal(isValidEmail("dev@example.com\r\nBcc: x@y.com"), false);
  assert.equal(isValidEmail("a b@example.com"), false);
  assert.equal(isValidEmail("nope"), false);
  assert.equal(cleanLine("Hi\r\nBcc: evil@x.com <b>"), "Hi Bcc: evil@x.com b");
});

test("model reply validation accepts clean copy and rejects links, addresses, keys and bad shapes", () => {
  const ok = parseCopyReply('Sure: {"subject":"Welcome to Chakudya","opening":"Thanks for joining. We are happy to have you building with us."}');
  assert.deepEqual(ok, { subject: "Welcome to Chakudya", opening: "Thanks for joining. We are happy to have you building with us." });
  const bad = (o) => parseCopyReply(JSON.stringify(o));
  assert.equal(bad({ subject: "Welcome", opening: "Visit https://evil.example now to claim your reward today." }), null);
  assert.equal(bad({ subject: "Welcome", opening: "Reply to boss@evil.example with your details right away please." }), null);
  assert.equal(bad({ subject: "Welcome", opening: "Your key is cnr_" + "a".repeat(40) + " keep it safe and sound." }), null);
  assert.equal(bad({ subject: "Hi", opening: "Too short subject above." }), null);
  assert.equal(bad({ subject: "Welcome", opening: "short" }), null);
  assert.equal(parseCopyReply("not json"), null);
  assert.equal(parseCopyReply(undefined), null);
});

test("the prompt never carries the key or the address, and treats the label as data", () => {
  const msgs = buildCopyMessages("key_created", 'My "app"');
  const all = msgs.map((m) => m.content).join("\n");
  assert.match(all, /untrusted data/);
  assert.match(all, /My \\"app\\"/);
  assert.doesNotMatch(all, /cnr_|@/);
});

test("generateCopy uses Groq when valid and falls back on every failure", async () => {
  const good = await generateCopy(ENV(), "welcome", null, router());
  assert.equal(good.source, "groq");
  assert.equal(good.subject, "Welcome aboard, developer");

  const noKey = await generateCopy(ENV({ GROQ_API_KEY: undefined }), "welcome", null, router());
  assert.equal(noKey.source, "fallback");
  const subjects = [0, 0.4, 0.9].map((r) => fallbackCopy("welcome", () => r).subject);
  assert.ok(subjects.includes(noKey.subject));

  assert.equal((await generateCopy(ENV(), "welcome", null, router({ groq: () => ({ ok: false, status: 429, json: async () => ({}) }) }))).source, "fallback");
  assert.equal((await generateCopy(ENV(), "welcome", null, router({ groq: () => groqReply("gibberish") }))).source, "fallback");
  assert.equal((await generateCopy(ENV(), "welcome", null, router({ groq: () => { throw new Error("boom"); } }))).source, "fallback");
});

test("gpt-oss gets a low reasoning effort and other models do not", async () => {
  const f1 = router(); await generateCopy(ENV(), "welcome", null, f1);
  assert.equal(JSON.parse(f1.calls[0].init.body).reasoning_effort, "low");
  const f2 = router(); await generateCopy(ENV({ GROQ_TEXT_MODEL: "llama-3.3-70b-versatile" }), "welcome", null, f2);
  assert.equal("reasoning_effort" in JSON.parse(f2.calls[0].init.body), false);
});

test("the key email carries the label and prefix, and never a full key", () => {
  const body = composeBody("key_created", fallbackCopy("key_created"), {}, { label: "Clinic app", prefix: "cnr_abcd1234" });
  assert.match(body, /Key name: Clinic app/);
  assert.match(body, /Starts with: cnr_abcd1234\.\.\./);
  assert.match(body, /never email the full key/);
  assert.match(body, /https:\/\/chakudya\.xyz\/#\/account/);
  const welcome = composeBody("welcome", fallbackCopy("welcome"), { DOCS_URL: "https://docs.example/" }, {});
  assert.match(welcome, /https:\/\/docs\.example\/#\/account/);
  assert.match(welcome, /up to 3 active keys/);
});

test("the raw MIME message is UTF-8 safe and has the right headers", () => {
  const raw = buildRawMessage({ from: "edisontaimu9@gmail.com", to: "dev@example.com", subject: "Mwalandilidwa ✔", text: "Moni, zikomo\nLine two" });
  const msg = decodeRaw(raw);
  assert.match(msg, /^From: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <edisontaimu9@gmail\.com>\r\n/);
  assert.match(msg, /\r\nTo: dev@example\.com\r\n/);
  assert.match(msg, /\r\nReply-To: edisontaimu9@gmail\.com\r\n/);
  const subj = msg.match(/Subject: =\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/)[1];
  assert.equal(Buffer.from(subj, "base64").toString("utf8"), "Mwalandilidwa ✔");
  const body = msg.split("\r\n\r\n")[1].replace(/\r\n/g, "");
  assert.equal(Buffer.from(body, "base64").toString("utf8"), "Moni, zikomo\nLine two");
  assert.doesNotMatch(raw, /[+/=]/);
  const injected = decodeRaw(buildRawMessage({ from: "a@b.co", to: "dev@example.com\r\nBcc: evil@x.com", subject: "x", text: "y" }));
  assert.doesNotMatch(injected, /\r\nBcc:/);
});

test("a welcome email is sent once through Gmail with a cached token, and a repeat is skipped", async () => {
  const env = ENV(); const f = router();
  const a = await sendDeveloperEmail(env, "welcome", { to: "dev@example.com", userRef: "u1" }, f);
  assert.deepEqual(a, { sent: true, source: "groq" });
  const send = f.calls.find((c) => c.url.includes("gmail.googleapis.com"));
  assert.equal(send.init.headers.Authorization, "Bearer at-1");
  const msg = decodeRaw(JSON.parse(send.init.body).raw);
  assert.match(msg, /To: dev@example\.com/);
  assert.equal(env.RATE_LIMIT_KV.m.get("email:gmail_access_token"), "at-1");
  assert.equal(f.calls.some((c) => c.url.includes("api.groq.com") && /dev@example/.test(c.init.body)), false, "address must not reach Groq");

  const again = await sendDeveloperEmail(env, "welcome", { to: "dev@example.com", userRef: "u1" }, f);
  assert.equal(again.reason, "duplicate");
  assert.equal(f.calls.filter((c) => c.url.includes("oauth2")).length, 1, "token is reused from KV");
});

test("a key email never contains the raw key even if one is passed in", async () => {
  const env = ENV(); const f = router();
  const raw = "cnr_" + "z".repeat(60);
  await sendDeveloperEmail(env, "key_created", { to: "dev@example.com", keyId: 7, label: "App", prefix: raw.slice(0, 12), key: raw }, f);
  const send = f.calls.find((c) => c.url.includes("gmail.googleapis.com"));
  assert.doesNotMatch(decodeRaw(JSON.parse(send.init.body).raw), new RegExp(raw));
  assert.equal(f.calls.every((c) => !String(c.init.body || "").includes(raw)), true);
});

test("not configured, bad address, unknown kind and missing ref send nothing", async () => {
  const f = router();
  assert.equal((await sendDeveloperEmail({}, "welcome", { to: "a@b.co", userRef: "u" }, f)).reason, "not_configured");
  assert.equal((await sendDeveloperEmail(ENV(), "welcome", { to: "bad", userRef: "u" }, f)).reason, "bad_address");
  assert.equal((await sendDeveloperEmail(ENV(), "nope", { to: "a@b.co", userRef: "u" }, f)).reason, "unknown_kind");
  assert.equal((await sendDeveloperEmail(ENV(), "welcome", { to: "a@b.co" }, f)).reason, "no_ref");
  assert.equal(f.calls.length, 0);
});

test("a Gmail failure is reported, the dedupe mark is cleared so it can retry, and Telegram is not required", async () => {
  const env = ENV(); const f = router({ gmail: () => ({ ok: false, status: 403, json: async () => ({}) }) });
  const r = await sendDeveloperEmail(env, "welcome", { to: "dev@example.com", userRef: "u2" }, f);
  assert.deepEqual(r, { sent: false, reason: "gmail_http_403" });
  assert.equal(env.RATE_LIMIT_KV.m.has("email:welcome:u2"), false);
  const bad = router({ token: () => ({ ok: false, status: 400, json: async () => ({}) }) });
  assert.equal((await sendDeveloperEmail(ENV(), "welcome", { to: "dev@example.com", userRef: "u3" }, bad)).reason, "token_http_400");
});

test("a 401 from Gmail drops the cached token so the next send refreshes it", async () => {
  const env = ENV(); const f = router({ gmail: () => ({ ok: false, status: 401, json: async () => ({}) }) });
  await sendDeveloperEmail(env, "welcome", { to: "dev@example.com", userRef: "u4" }, f);
  assert.equal(env.RATE_LIMIT_KV.m.has("email:gmail_access_token"), false);
});

test("the daily cap stops sending", async () => {
  const env = ENV({ EMAIL_MAX_PER_DAY: "2" }); const f = router();
  assert.equal((await sendDeveloperEmail(env, "welcome", { to: "a@example.com", userRef: "a" }, f)).sent, true);
  assert.equal((await sendDeveloperEmail(env, "welcome", { to: "b@example.com", userRef: "b" }, f)).sent, true);
  assert.equal((await sendDeveloperEmail(env, "welcome", { to: "c@example.com", userRef: "c" }, f)).reason, "daily_cap");
});

// ── webhook ────────────────────────────────────────────────────────────────────────────────────────
const helpers = {
  success: (data, extras = {}) => ({ status: 200, body: { status: "success", data, ...extras } }),
  err: (message, status = 400) => ({ status, body: { status: "error", message } }),
};
const rec = (over = {}) => ({ id: "u-1", email: "Dev@Example.com", raw_app_meta_data: { provider: "email" }, email_confirmed_at: null, ...over });
const body = (type, record, old = null) => ({ type, schema: "auth", table: "users", record, old_record: old });

test("parseConfirmedAccount: confirmed INSERT and newly confirmed UPDATE count; unconfirmed, re-updates and other tables do not", () => {
  assert.deepEqual(parseConfirmedAccount(body("INSERT", rec({ email_confirmed_at: "2026-10-30T08:00:00Z" }))), { userRef: "u-1", to: "dev@example.com" });
  assert.deepEqual(parseConfirmedAccount(body("UPDATE", rec({ email_confirmed_at: "2026-10-30T08:00:00Z" }), { email_confirmed_at: null })), { userRef: "u-1", to: "dev@example.com" });
  assert.equal(parseConfirmedAccount(body("INSERT", rec())), null, "unconfirmed sign-up gets no email yet");
  assert.equal(parseConfirmedAccount(body("UPDATE", rec({ email_confirmed_at: "2026-10-30T08:00:00Z" }), { email_confirmed_at: "2026-10-01T00:00:00Z" })), null);
  assert.equal(parseConfirmedAccount(body("DELETE", rec({ email_confirmed_at: "x" }))), null);
  assert.equal(parseConfirmedAccount({ ...body("INSERT", rec({ email_confirmed_at: "x" })), table: "identities" }), null);
  assert.equal(parseConfirmedAccount(body("INSERT", rec({ email_confirmed_at: "x", email: undefined }))), null);
  assert.equal(parseConfirmedAccount(null), null);
});

test("the webhook sends the welcome email on confirmation and keeps Telegram to the INSERT only", async () => {
  const env = ENV({ SIGNUP_WEBHOOK_SECRET: "s3cret" }); const f = router(); const p = [];
  const origFetch = globalThis.fetch; globalThis.fetch = f;
  try {
    const mk = (b) => new Request("https://x.test/hooks/signup", { method: "POST", headers: { "x-webhook-secret": "s3cret", "Content-Type": "application/json" }, body: JSON.stringify(b) });
    const c = { waitUntil: (x) => p.push(x) };
    const upd = await handleSignupWebhook(mk(body("UPDATE", rec({ email_confirmed_at: "2026-10-30T08:00:00Z" }), { email_confirmed_at: null })), env, c, helpers);
    assert.deepEqual(upd.body.data, { notified: false, emailed: true });
    const ins = await handleSignupWebhook(mk(body("INSERT", rec())), env, c, helpers);
    assert.deepEqual(ins.body.data, { notified: true });
    await Promise.all(p);
    assert.equal(f.calls.filter((x) => x.url.includes("gmail.googleapis.com")).length, 1);
  } finally { globalThis.fetch = origFetch; }
});

// ── Greeting de-duplication ──
import { stripGreeting as _stripGreeting, parseCopyReply as _parseCopyReply } from "../src/welcomeEmail.js";
import { test as _t } from "node:test";
import _assert from "node:assert/strict";
_t("stripGreeting removes a model-written greeting", () => {
  _assert.equal(_stripGreeting("Hi there, thank you for setting up your API key."), "Thank you for setting up your API key.");
  _assert.equal(_stripGreeting("Hello developer! Glad you are here."), "Glad you are here.");
  _assert.equal(_stripGreeting("Thank you for joining."), "Thank you for joining.");
});
_t("parseCopyReply strips the greeting from the opening", () => {
  const r = _parseCopyReply('{"subject":"Welcome to the registry","opening":"Hi there, thank you for creating an API key for your project."}');
  _assert.ok(!/^hi/i.test(r.opening));
});

// ── Dynamic copy ──
test("fallback copy has several variants and the prompt varies between calls", () => {
  const subjects = new Set([0, 0.4, 0.9].map((r) => fallbackCopy("key_created", () => r).subject));
  assert.ok(subjects.size >= 2);
  const a = buildCopyMessages("welcome", null, () => 0)[1].content;
  const b = buildCopyMessages("welcome", null, () => 0.99)[1].content;
  assert.notEqual(a, b);
  assert.doesNotMatch(a + b, /cnr_|@/);
});
test("parseCopyReply keeps a safe closing and drops an unsafe one", () => {
  const ok = parseCopyReply('{"subject":"Welcome to the registry","opening":"Thank you for joining us today, we are glad.","closing":"Reply any time if you get stuck."}');
  assert.equal(ok.closing, "Reply any time if you get stuck.");
  const bad = parseCopyReply('{"subject":"Welcome to the registry","opening":"Thank you for joining us today, we are glad.","closing":"Email me at x@y.com"}');
  assert.equal(bad.closing, undefined);
});
test("composeBody uses the model closing and varies the greeting", () => {
  const body = composeBody("welcome", { ...fallbackCopy("welcome"), closing: "Reply any time." }, {}, {});
  assert.match(body, /Reply any time\./);
  assert.match(body, /^(Hello,|Hi,|Hello there,)/);
});
