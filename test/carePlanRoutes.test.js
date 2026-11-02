// End-to-end through the Worker entry point: /care-plan auth, methods, validation, engines wired in.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { MEAL_FOODS } from "./helpers/mealFoods.js";

const realFetch = globalThis.fetch;
globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } };
before(() => { globalThis.fetch = async (u) => { const url = String(u); if (url.includes("/foods")) return new Response(JSON.stringify(MEAL_FOODS), { status: 200, headers: { "Content-Type": "application/json", "Content-Range": `0-${MEAL_FOODS.length - 1}/${MEAL_FOODS.length}` } }); return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } }); }; });
after(() => { globalThis.fetch = realFetch; });

const kv = new Map();
const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_KEY: "svc", ADMIN_API_KEY: "root-secret", RATE_LIMIT_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };
const ctx = { waitUntil: () => {} };
let ip = 10;
const call = (method, path, body, token = "root-secret") =>
  worker.fetch(new Request("https://api.test" + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", "CF-Connecting-IP": `10.8.${Math.floor(ip / 250)}.${ip++ % 250}` }, body: body === undefined || body === null ? undefined : JSON.stringify(body) }), env, ctx);
const read = async (res) => ({ status: res.status, body: await res.json() });

describe("/care-plan", () => {
  test("every route needs a key", async () => {
    assert.equal((await call("POST", "/care-plan/adime", {}, null)).status, 401);
    assert.equal((await call("GET", "/care-plan/reference", null, null)).status, 401);
  });
  test("methods and unknown paths", async () => {
    assert.equal((await call("GET", "/care-plan/adime")).status, 405);
    assert.equal((await call("POST", "/care-plan/reference", {})).status, 405);
    assert.equal((await call("GET", "/care-plan/nothing")).status, 404);
  });
  test("bad input is a 400 with a reason", async () => {
    const r = await read(await call("POST", "/care-plan/adime", { patient: { age_years: 30 }, anthropometry: { weight_kg: 60 } }));
    assert.equal(r.status, 400);
    assert.match(r.body.message, /sex/);
  });
  test("an adult record returns a finished ADIME note", async () => {
    const r = await read(await call("POST", "/care-plan/adime", {
      patient: { name: "Test Patient", sex: "female", age_years: 34, setting: "hospital" },
      anthropometry: { weight_kg: 41, height_cm: 160, usual_weight_kg: 50, weight_loss_days: 91 },
      clinical: { conditions: ["advanced HIV"], appetite: "poor" },
      diet: { energy_kcal: 700, protein_g: 25 },
    }));
    assert.equal(r.status, 200);
    const d = r.body.data;
    assert.ok(d.adime.assessment && d.adime.diagnosis && d.adime.intervention && d.adime.monitoring_evaluation);
    assert.ok(d.adime.diagnosis.statements.length >= 2);
    assert.equal(d.note.format, "markdown");
    assert.match(d.note.text, /Nutrition care note \(ADIME\)/);
  });
  test("a child record runs the WHO growth engine and survives missing reference rows", async () => {
    const r = await read(await call("POST", "/care-plan/adime", { patient: { sex: "male", age_months: 30, setting: "community" }, anthropometry: { weight_kg: 9, height_cm: 85, muac_mm: 150 } }));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.subject.group, "child_or_adolescent");
  });
  test("meal_plan: true attaches a plan built on the prescription", async () => {
    const r = await read(await call("POST", "/care-plan/adime", { patient: { sex: "female", age_years: 40 }, anthropometry: { weight_kg: 98, height_cm: 165 }, activity: { pal_category: "low_active" }, meal_plan: { days: 2 } }));
    assert.equal(r.status, 200);
    const mp = r.body.data.adime.intervention.meal_plan;
    assert.ok(mp, JSON.stringify(r.body.data.sections_unavailable));
    assert.equal(mp.plan.length, 2);
  });
  test("meal_plan is skipped with a reason when there is no energy target", async () => {
    const r = await read(await call("POST", "/care-plan/adime", { patient: { sex: "female", age_months: 20 }, anthropometry: { weight_kg: 7.2, height_cm: 78, oedema: true }, meal_plan: true }));
    assert.equal(r.status, 200);
    assert.ok(r.body.data.sections_unavailable.some((x) => x.section === "meal_plan"));
  });
  test("refeeding risk with no refeeding rows readable: the note still returns, initial target is reported unavailable", async () => {
    const r = await read(await call("POST", "/care-plan/adime", { patient: { sex: "female", age_years: 34, setting: "hospital" }, anthropometry: { weight_kg: 41, height_cm: 160, usual_weight_kg: 50, weight_loss_days: 91 }, meal_plan: true }));
    assert.equal(r.status, 200);
    const rx = r.body.data.adime.intervention.prescription;
    assert.equal(rx.energy_is_provisional, true);
    assert.equal(rx.refeeding.initial, null);
    assert.ok(r.body.data.sections_unavailable.some((x) => x.section === "refeedingInit"));
    assert.ok(r.body.data.sections_unavailable.some((x) => x.section === "meal_plan"));
  });
  test("refeeding screen: missing baseline electrolytes are flagged explicitly end to end, and intake history is validated", async () => {
    const body = { patient: { sex: "female", age_years: 34, setting: "hospital" }, anthropometry: { weight_kg: 41, height_cm: 160, usual_weight_kg: 50, weight_loss_days: 91 }, clinical: { intake: { days_negligible: 8 } } };
    const r = await read(await call("POST", "/care-plan/adime", body));
    assert.equal(r.status, 200);
    const a = r.body.data.adime.assessment;
    assert.equal(a.refeeding_risk.level, "significant");
    assert.deepEqual(a.refeeding_screen.missing_information.filter((m) => m.item.startsWith("baseline_")).map((m) => m.item), ["baseline_potassium", "baseline_phosphate", "baseline_magnesium"]);
    assert.ok(r.body.data.warnings.some((w) => /missing/.test(w)));
    const bad = await read(await call("POST", "/care-plan/adime", { ...body, clinical: { intake: { days_negligible: "lots" } } }));
    assert.equal(bad.status, 400);
    assert.match(bad.body.message ?? bad.body.error ?? "", /days_negligible/);
  });
  test("reference", async () => {
    const r = await read(await call("GET", "/care-plan/reference"));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.endpoint, "POST /care-plan/adime");
  });
});
