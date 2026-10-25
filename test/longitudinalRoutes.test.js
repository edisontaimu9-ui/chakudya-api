// /longitudinal routes through the Worker entry point. Adult and MUAC-only data, so no WHO reference rows are needed; the database read is faked empty.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const realFetch = globalThis.fetch;
globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } };
before(() => {
  globalThis.fetch = async () => new Response("[]", { status: 200, headers: { "Content-Type": "application/json", "Content-Range": "0-0/0" } });
});
after(() => { globalThis.fetch = realFetch; });

const kv = new Map();
const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_KEY: "svc", ADMIN_API_KEY: "root-secret", RATE_LIMIT_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };
const ctx = { waitUntil: () => {} };
let ip = 10;
const call = (method, path, body, token = "root-secret") =>
  worker.fetch(new Request("https://api.test" + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", "CF-Connecting-IP": `10.8.${Math.floor(ip / 250)}.${ip++ % 250}` },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  }), env, ctx);
const read = async (res) => ({ status: res.status, body: await res.json() });

const adult = (id, weights) => ({
  id,
  visits: weights.map((w, i) => ({ date: `2025-0${i + 1}-10`, weight_kg: w, height_cm: 170 })),
});

describe("/longitudinal", () => {
  test("every route needs a key", async () => {
    assert.equal((await call("POST", "/longitudinal/analyse", { visits: [] }, null)).status, 401);
    assert.equal((await call("POST", "/longitudinal/cohort", { participants: [] }, null)).status, 401);
    assert.equal((await call("GET", "/longitudinal/reference", undefined, null)).status, 401);
  });

  test("method checks and unknown paths", async () => {
    assert.equal((await call("GET", "/longitudinal/analyse")).status, 405);
    assert.equal((await call("POST", "/longitudinal/reference", {})).status, 405);
    assert.equal((await call("GET", "/longitudinal/nothing")).status, 404);
  });

  test("reference lists its sections and rejects an unknown one", async () => {
    const all = await read(await call("GET", "/longitudinal/reference"));
    assert.equal(all.status, 200);
    assert.deepEqual(all.body.data.sections, ["input", "variables", "conditions", "patterns", "thresholds", "limits"]);
    const one = await read(await call("GET", "/longitudinal/reference?section=limits"));
    assert.equal(one.body.data.limits.max_participants, 300);
    assert.equal((await call("GET", "/longitudinal/reference?section=nope")).status, 400);
  });

  test("analyse: invalid JSON and missing visits are 400", async () => {
    assert.equal((await call("POST", "/longitudinal/analyse", "{not json")).status, 400);
    assert.equal((await call("POST", "/longitudinal/analyse", {})).status, 400);
  });

  test("analyse: one adult's weight change and trend", async () => {
    const r = await read(await call("POST", "/longitudinal/analyse", { ...adult("A1", [70, 68, 66]), options: { population: "adult" } }));
    assert.equal(r.status, 200);
    const d = r.body.data;
    assert.equal(d.participant.visits.length, 3);
    assert.equal(d.participant.visits[2].measurements.bmi, 22.84);
    assert.equal(d.participant.visits[2].since_baseline.weight_kg.change, -4);
  });

  test("cohort: paired change across participants, and a bad participant is left out", async () => {
    const r = await read(await call("POST", "/longitudinal/cohort", {
      participants: [adult("a", [70, 66]), adult("b", [80, 78]), { id: "bad", visits: "x" }],
      options: { population: "adult" },
    }));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.cohort.participants.analysed, 2);
    assert.deepEqual(r.body.data.excluded.map((x) => x.id), ["bad"]);
  });

  test("cohort: no usable participant is 400", async () => {
    assert.equal((await call("POST", "/longitudinal/cohort", { participants: [{ visits: [] }] })).status, 400);
  });

  test("the root lists the routes", async () => {
    const r = await read(await call("GET", "/"));
    assert.ok(JSON.stringify(r.body.data).includes("POST /longitudinal/cohort"));
  });
});
