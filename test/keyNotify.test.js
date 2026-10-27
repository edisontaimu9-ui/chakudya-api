import { test } from "node:test";
import assert from "node:assert/strict";
import { notifyKeyEvent } from "../src/keyNotify.js";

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

test("key created and revoked send one message each with id and label, and never the secret parts", async () => {
  const t = tg(); const env = ENV();
  try {
    await notifyKeyEvent(env, "created", { via: "developer", id: 12, label: "My app", key: "cnr_" + "a".repeat(64), key_hash: "abc", key_prefix: "cnr_aaaa", email: "dev@example.com" });
    await notifyKeyEvent(env, "created", { via: "admin", id: 13, label: "Reviewer Grace", role: "reviewer" });
    await notifyKeyEvent(env, "revoked", { via: "developer", id: 12 });
    assert.equal(t.calls.length, 3);
    assert.match(t.calls[0].text, /API key created/);
    assert.match(t.calls[0].text, /My app/);
    assert.match(t.calls[0].text, /developer key/);
    assert.doesNotMatch(t.calls[0].text, /cnr_|dev@example|key_hash|abc/);
    assert.match(t.calls[1].text, /admin\/reviewer key/);
    assert.match(t.calls[1].text, /role:<\/b> reviewer/);
    assert.match(t.calls[2].text, /API key revoked/);
  } finally { t.restore(); }
});

test("the same key event is not repeated, and a developer's first key announces them once", async () => {
  const t = tg(); const env = ENV();
  try {
    await notifyKeyEvent(env, "revoked", { via: "admin", id: 5 });
    assert.equal((await notifyKeyEvent(env, "revoked", { via: "admin", id: 5 })).reason, "duplicate");
    assert.equal((await notifyKeyEvent(env, "new_user", { id: 20, label: "First", userRef: "uuid-1" })).sent, true);
    assert.equal((await notifyKeyEvent(env, "new_user", { id: 21, label: "Again", userRef: "uuid-1" })).reason, "duplicate");
    assert.match(t.calls[1].text, /New developer \(first API key\)/);
    assert.doesNotMatch(t.calls[1].text, /uuid-1/);
  } finally { t.restore(); }
});

test("missing ids, unknown kinds and unconfigured Telegram send nothing and never throw", async () => {
  assert.equal((await notifyKeyEvent(ENV(), "created", { via: "admin" })).reason, "no_id");
  assert.equal((await notifyKeyEvent(ENV(), "bogus", { id: 1 })).reason, "unknown_kind");
  assert.equal((await notifyKeyEvent({}, "created", { id: 1 })).reason, "not_configured");
});
