// End-to-end through the Worker entry point: /meal-plan auth, methods, validation, and the one foods read.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { MEAL_FOODS } from "./helpers/mealFoods.js";

const realFetch = globalThis.fetch;
globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } };
let foodsReads = 0;
before(() => { globalThis.fetch = async (u) => { if (String(u).includes("/foods")) { foodsReads++; return new Response(JSON.stringify(MEAL_FOODS), { status: 200, headers: { "Content-Type": "application/json", "Content-Range": `0-${MEAL_FOODS.length - 1}/${MEAL_FOODS.length}` } }); } return new Response("[]", { status: 200 }); }; });
after(() => { globalThis.fetch = realFetch; });

const kv = new Map();
const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_KEY: "svc", ADMIN_API_KEY: "root-secret", RATE_LIMIT_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };
const ctx = { waitUntil: () => {} };
let ip = 10;
const call = (method, path, body, token = "root-secret") =>
  worker.fetch(new Request("https://api.test" + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", "CF-Connecting-IP": `10.7.${Math.floor(ip / 250)}.${ip++ % 250}` }, body: body === undefined || body === null ? undefined : JSON.stringify(body) }), env, ctx);
const read = async (res) => ({ status: res.status, body: await res.json() });

describe("/meal-plan", () => {
  test("every route needs a key", async () => {
    assert.equal((await call("POST", "/meal-plan/generate", { energy_kcal: 2000 }, null)).status, 401);
    assert.equal((await call("GET", "/meal-plan/reference", null, null)).status, 401);
  });
  test("methods and unknown paths", async () => {
    assert.equal((await call("GET", "/meal-plan/generate")).status, 405);
    assert.equal((await call("POST", "/meal-plan/reference", {})).status, 405);
    assert.equal((await call("GET", "/meal-plan/nothing")).status, 404);
  });
  test("reference", async () => {
    const r = await read(await call("GET", "/meal-plan/reference"));
    assert.equal(r.status, 200);
    assert.ok(r.body.data.roles.length >= 14);
  });
  test("generates a plan from the foods table, and reuses the read", async () => {
    const r = await read(await call("POST", "/meal-plan/generate", { energy_kcal: 2000, days: 3 }));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.plan.length, 3);
    assert.equal(r.body.data.targets.energy_kcal, 2000);
    const before = foodsReads;
    assert.equal((await call("POST", "/meal-plan/generate", { energy_kcal: 1800, days: 1 })).status, 200);
    assert.equal(foodsReads, before);
  });
  test("bad input is a 400 with a reason", async () => {
    const r = await read(await call("POST", "/meal-plan/generate", { energy_kcal: 100 }));
    assert.equal(r.status, 400);
    assert.match(JSON.stringify(r.body), /800 to 6000/);
    assert.equal((await call("POST", "/meal-plan/generate", { energy_kcal: 900, age_years: 1 })).status, 400);
  });
  test("invalid JSON is a 400", async () => {
    const res = await worker.fetch(new Request("https://api.test/meal-plan/generate", { method: "POST", headers: { Authorization: "Bearer root-secret", "Content-Type": "application/json", "CF-Connecting-IP": "10.7.9.9" }, body: "{nope" }), env, ctx);
    assert.equal(res.status, 400);
  });
});
