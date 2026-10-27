import { test } from "node:test";
import assert from "node:assert/strict";
import { notifyFoodEvent } from "../src/foodNotify.js";

function fakeKv() {
  const m = new Map();
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } };
}
function tg() {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true }; };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}
const ENV = () => ({ TELEGRAM_BOT_TOKEN: "123456:ABCdef_ghiJKLmno-pqrSTUvwx_yz0123456", TELEGRAM_CHAT_ID: "-1001", RATE_LIMIT_KV: fakeKv() });
const resp = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const row = { id: 7, product_name: "Maize Meal 5kg", barcode: "6001234567890", ai_confidence: 0.82, submitted_by_ip: "41.70.1.2", reviewed_by: "reviewer-1", rejection_reason: "Photo unreadable" };

test("a new submission sends one message with product, barcode and how it arrived, and leaves the response readable", async () => {
  const t = tg(); const env = ENV();
  try {
    const r = resp({ status: "success", data: row, needs_review: false });
    const out = await notifyFoodEvent(env, "submitted", r, { via: "scan" });
    assert.equal(out.sent, true);
    assert.equal((await r.json()).data.id, 7); // the original response body is still unread
    const text = t.calls[0].body.text;
    assert.match(text, /Food submitted for review/);
    assert.match(text, /Maize Meal 5kg/);
    assert.match(text, /6001234567890/);
    assert.match(text, /via:<\/b> scan/);
    assert.match(text, /confidence:<\/b> 82%/);
    assert.doesNotMatch(text, /41\.70|submitted_by/);
  } finally { t.restore(); }
});

test("approved and rejected name the reviewer, and rejected adds the reason", async () => {
  const t = tg(); const env = ENV();
  try {
    await notifyFoodEvent(env, "approved", resp({ status: "success", data: row }), { id: "7" });
    await notifyFoodEvent(env, "rejected", resp({ status: "success", data: row }), { id: "7" });
    assert.match(t.calls[0].body.text, /Food approved/);
    assert.match(t.calls[0].body.text, /by:<\/b> reviewer-1/);
    assert.doesNotMatch(t.calls[0].body.text, /Photo unreadable/);
    assert.match(t.calls[1].body.text, /Food rejected/);
    assert.match(t.calls[1].body.text, /reason:<\/b> Photo unreadable/);
  } finally { t.restore(); }
});

test("the same review is not sent twice, and failures, 409 duplicates and missing ids send nothing", async () => {
  const t = tg(); const env = ENV();
  try {
    assert.equal((await notifyFoodEvent(env, "approved", resp({ status: "success", data: row }), {})).sent, true);
    assert.equal((await notifyFoodEvent(env, "approved", resp({ status: "success", data: row }), {})).reason, "duplicate");
    assert.equal((await notifyFoodEvent(env, "submitted", resp({ status: "error", message: "x" }, 400), {})).reason, "not_success");
    assert.equal((await notifyFoodEvent(env, "submitted", resp({ status: "success", already_exists: true, data: row }, 409), {})).reason, "not_success");
    assert.equal((await notifyFoodEvent(env, "submitted", resp({ status: "success", already_exists: true, data: row }, 200), {})).reason, "not_new");
    assert.equal((await notifyFoodEvent(env, "approved", resp({ status: "success", data: {} }), {})).reason, "no_id");
    assert.equal(t.calls.length, 1);
  } finally { t.restore(); }
});

test("a resubmission after rejection notifies, with a note, and flags low-confidence scans", async () => {
  const t = tg(); const env = ENV();
  try {
    await notifyFoodEvent(env, "submitted", resp({ status: "success", data: row, needs_review: true, resubmission_of_rejected: 7 }), { via: "submit" });
    assert.match(t.calls[0].body.text, /resubmitted after an earlier rejection/);
    assert.match(t.calls[0].body.text, /needs a careful check/);
  } finally { t.restore(); }
});

test("without Telegram configured it does nothing and never throws on a broken response", async () => {
  assert.equal((await notifyFoodEvent({}, "approved", resp({ status: "success", data: row }), {})).reason, "not_configured");
  assert.equal((await notifyFoodEvent(ENV(), "approved", new Response("not json", { status: 200 }), {})).sent, false);
  assert.equal((await notifyFoodEvent(ENV(), "approved", null, {})).sent, false);
});
