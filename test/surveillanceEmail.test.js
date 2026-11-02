import { test } from "node:test";
import assert from "node:assert/strict";
import { reportDue, composeSubject, composeText, runScheduledSurveillanceReport, handleSurveillanceReport, reportRecipient } from "../src/surveillanceEmail.js";

const helpers = { success: (data) => ({ ok: true, data }), err: (message, status = 400) => ({ ok: false, message, status }) };

const insight = { priority: "high", title: "Dedza: higher wasting among under-5s", detail: "30 of 100 screened (30%) against 10% nationally.", confidence: "moderate", suggested_actions: ["Boost CMAM outreach."] };
const data = {
  window: { from: "2025-12", to: "2026-11" },
  comparison_windows: { recent: "2026-09 to 2026-11", baseline: "2025-12 to 2026-08" },
  summary: { insights: 1, critical: 0, high: 1, medium: 0, info: 0, shown: 1 },
  insights: [insight],
  data_quality: { records: 1200, districts_reporting: 20, districts_total: 28, months_in_window: 12, notes: ["8 of 28 districts have fewer than 10 records in this window and are not analysed."] },
};

// db whose rpc returns empty arrays, enough for buildInsights to run
const fakeDb = { async rpc() { return { ok: true, status: 200, body: [] }; } };
const env = { SURVEILLANCE_STORE: "true", GMAIL_CLIENT_ID: "x", GMAIL_CLIENT_SECRET: "x", GMAIL_REFRESH_TOKEN: "x" };

test("due: Monday 07:00 CAT only", () => {
  assert.equal(reportDue(new Date("2026-11-02T05:10:00Z")), "2026-11-02"); // Mon 07:10 CAT
  assert.equal(reportDue(new Date("2026-11-03T05:10:00Z")), null);          // Tuesday
  assert.equal(reportDue(new Date("2026-11-02T04:10:00Z")), null);          // Mon 06:10 CAT
  assert.equal(reportDue(new Date("2026-11-02T04:10:00Z"), { SURVEILLANCE_REPORT_HOUR_CAT: "6" }), "2026-11-02");
});

test("subject and text carry findings, quality notes and the caveat; no em dashes", () => {
  assert.match(composeSubject(data, "2026-11-02"), /1 priority finding/);
  const t = composeText(data, "2026-11-02");
  assert.match(t, /\[HIGH\] Dedza/);
  assert.match(t, /Districts reporting: 20 of 28/);
  assert.match(t, /Action: Boost CMAM outreach/);
  assert.ok(!t.includes("\u2014"));
});

test("recipient falls back to the summary recipient", () => {
  assert.equal(reportRecipient({ SURVEILLANCE_REPORT_TO: "a@b.mw" }), "a@b.mw");
  assert.equal(reportRecipient({}), "edisontaimu3@gmail.com");
});

test("scheduler skips when off, outside the hour, or already sent", async () => {
  const mon = new Date("2026-11-02T05:10:00Z");
  assert.deepEqual(await runScheduledSurveillanceReport({ ...env, SURVEILLANCE_REPORT_EMAIL: "false" }, fakeDb, mon), []);
  assert.deepEqual(await runScheduledSurveillanceReport({ ...env, SURVEILLANCE_STORE: "false" }, fakeDb, mon), []);
  assert.deepEqual(await runScheduledSurveillanceReport(env, fakeDb, new Date("2026-11-03T05:10:00Z")), []);
  const kv = { async get() { return "1"; }, async put() {} };
  assert.deepEqual(await runScheduledSurveillanceReport({ ...env, RATE_LIMIT_KV: kv }, fakeDb, mon), []);
});

test("scheduler sends once and records it", async () => {
  const mon = new Date("2026-11-02T05:10:00Z");
  const puts = [];
  const kv = { async get() { return null; }, async put(k) { puts.push(k); }, async delete() {} };
  const fetchImpl = async (url) => (String(url).includes("token") || String(url).includes("oauth2"))
    ? { ok: true, status: 200, json: async () => ({ access_token: "t" }) }
    : { ok: true, status: 200, json: async () => ({}) };
  const out = await runScheduledSurveillanceReport({ ...env, RATE_LIMIT_KV: kv }, fakeDb, mon, fetchImpl);
  assert.equal(out.length, 1);
  assert.equal(out[0].sent, true);
  assert.ok(puts.includes("surveillance-report:2026-11-02"));
  assert.equal(puts.filter((k) => k.startsWith("surveillance-report:")).length, 1);
});

test("admin route: preview works, send needs ?send=true", async () => {
  const get = await handleSurveillanceReport({ method: "GET", url: "https://x/surveillance/report" }, fakeDb, env, helpers);
  assert.equal(get.ok, true);
  assert.match(get.data.subject, /surveillance report/);
  const post = await handleSurveillanceReport({ method: "POST", url: "https://x/surveillance/report" }, fakeDb, env, helpers);
  assert.equal(post.status, 400);
  const off = await handleSurveillanceReport({ method: "GET", url: "https://x/surveillance/report" }, fakeDb, { SURVEILLANCE_STORE: "false" }, helpers);
  assert.equal(off.status, 503);
});
