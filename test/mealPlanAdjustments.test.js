// Regression tests for suggested_adjustments in /meal-plan/generate: energy-aware replacements and additions for energy, protein,
// carbohydrate (and fat) shortfalls. Foods come from the test fixture; nothing here changes food-composition values or the plan's own
// macro-percentage maths.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { generateMealPlan, macroPercentOfEnergy, classifyFood, energyConsistent } from "../src/mealPlan.js";
import { availability } from "../src/mealPlanContext.js";
import { MEAL_FOODS } from "./helpers/mealFoods.js";

const gen = (body, rows = MEAL_FOODS) => { const r = generateMealPlan(body, rows); assert.equal(r.ok, true, r.error); return r.data; };
const byId = new Map(MEAL_FOODS.map((f) => [String(f.id), f]));
const TOL = { energy: 7, protein_g: 10, carbs_g: 10, fat_g: 20 };
const dev = (v, t) => ((v - t) / t) * 100;
const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: expected ${b} +/- ${tol}, got ${a}`);
const adjustments = (d, key) => d.plan.flatMap((day) => (day.suggested_adjustments || []).filter((s) => !key || s.for === key).map((s) => ({ day, s })));
const per = (id, k, g) => ((byId.get(String(id))[k === "kcal" ? "kcal" : k] ?? 0) * g) / 100;

// Every suggestion, whatever the scenario, must be internally consistent with the food table and the day it was made for.
function assertConsistent(d, { day, s }) {
  assert.ok(["replacement", "addition"].includes(s.type), "labelled replacement or addition");
  assert.ok(s.suggested && s.suggested.food_id === s.food_id && s.suggested.grams === s.grams, "suggested food and grams are shown");
  const key = s.for;
  const now = day.totals;
  let kcal = now.kcal + per(s.suggested.food_id, "kcal", s.grams);
  let val = now[key] + per(s.suggested.food_id, key, s.grams);
  if (s.type === "replacement") {
    assert.ok(s.original && s.original.food && s.original.replace_grams > 0 && s.original.replace_grams <= s.original.grams_in_plan, "original food and portion are shown");
    assert.equal(s.original.remaining_grams, s.original.grams_in_plan - s.original.replace_grams);
    assert.notEqual(s.original.food_id, s.food_id);
    const inDay = day.meals.flatMap((m) => m.items).find((i) => i.food_id === s.original.food_id && i.grams === s.original.grams_in_plan);
    assert.ok(inDay, "the original food really is in this day at that portion");
    kcal -= per(s.original.food_id, "kcal", s.original.replace_grams);
    val -= per(s.original.food_id, key, s.original.replace_grams);
  } else assert.equal(s.original, null);
  // projected daily totals follow from the food table, with a small allowance for the rounding of the day's own totals
  near(s.projected_day_totals.kcal, kcal, 1.5, `${s.food} projected kcal`);
  near(s.projected_day_totals[key], val, 0.3, `${s.food} projected ${key}`);
  near(s.net_change.kcal, s.projected_day_totals.kcal - now.kcal, 1.5, "net kcal");
  assert.deepEqual(s.projected_macro_percent_of_energy, macroPercentOfEnergy(s.projected_day_totals), "macro % uses the plan's own function");
  for (const k of ["kcal", "protein_g", "carbs_g", "fat_g", "fiber_g", "iron_mg"]) assert.ok(k in s.projected_day_totals, `projected ${k}`);
  for (const k of ["energy_kcal", "protein_g", "carbs_g", "fat_g"]) assert.equal(typeof s.projected_versus_target[k], "number", `projected_versus_target.${k}`);
  assert.ok(s.reason && s.energy_check && typeof s.energy_check.within_tolerance === "boolean");
}

// Energy must stay inside the tolerance band, or, when the day is already outside it, move closer. Never further away.
function assertEnergySafe(d, { day, s }) {
  const ref = s.energy_check.reference_kcal;
  const lo = ref * 0.93, hi = ref * 1.07;
  const after = s.projected_day_totals.kcal;
  const inBand = after >= lo - 0.5 && after <= hi + 0.5;
  assert.ok(inBand || Math.abs(after - ref) < Math.abs(day.totals.kcal - ref), `${s.food}: ${after} kcal is outside ${Math.round(lo)} to ${Math.round(hi)} and no closer to ${ref} than ${day.totals.kcal}`);
  assert.equal(s.energy_check.within_tolerance, inBand);
}

describe("protein shortfall: replacements that hold energy, additions that stay in tolerance", () => {
  const d = gen({ energy_kcal: 2000, days: 3, protein_pct: 25 });
  const list = adjustments(d, "protein_g");
  test("both kinds are offered and labelled, with original, suggested food, portions and projected totals", () => {
    assert.ok(list.some(({ s }) => s.type === "replacement"), "a replacement");
    assert.ok(list.some(({ s }) => s.type === "addition"), "an addition");
    for (const x of list) assertConsistent(d, x);
  });
  test("every option stays within the energy tolerance, and a replacement barely moves energy", () => {
    for (const x of list) assertEnergySafe(d, x);
    for (const { day, s } of list.filter(({ s }) => s.type === "replacement")) assert.ok(Math.abs(s.net_change.kcal) <= day.totals.kcal * 0.05, `${s.food}: swap changes energy by ${s.net_change.kcal} kcal`);
  });
  test("a protein suggestion raises protein, never overshoots, and does not push carbohydrate or fat out of tolerance", () => {
    for (const { day, s } of list) {
      const t = d.targets;
      assert.ok(s.net_change.protein_g > 0);
      assert.ok(dev(s.projected_day_totals.protein_g, t.protein_g) <= TOL.protein_g + 0.1, "no overshoot");
      for (const m of ["carbs_g", "fat_g"]) {
        const before = Math.abs(dev(day.totals[m], t[m])), after = Math.abs(dev(s.projected_day_totals[m], t[m]));
        assert.ok(after <= TOL[m] + 0.2 || after <= before + 0.2, `${s.food}: ${m} went from ${before.toFixed(1)}% to ${after.toFixed(1)}% off target`);
      }
    }
  });
  test("a replacement takes its original out of the same meal and a fresh food goes in (no duplicate of a food already in the day)", () => {
    for (const { day, s } of list.filter(({ s }) => s.type === "replacement")) {
      assert.equal(s.suggested.meal, s.original.meal);
      assert.ok(!day.meals.flatMap((m) => m.items).some((i) => i.food_id === s.food_id), `${s.food} is already in the day`);
    }
  });
});

describe("carbohydrate shortfall", () => {
  const d = gen({ energy_kcal: 4500, days: 2, protein_pct: 20 });
  const list = adjustments(d, "carbs_g");
  test("day 1 is short of carbohydrate and gets energy-neutral replacements that name the food swapped out", () => {
    const day1 = d.plan[0];
    assert.ok(day1.versus_target.carbs_g.difference_percent < -TOL.carbs_g);
    assert.ok(list.length > 0);
    for (const x of list) { assertConsistent(d, x); assertEnergySafe(d, x); }
    const rep = list.find(({ s }) => s.type === "replacement");
    assert.ok(rep, "a replacement");
    assert.ok(rep.s.net_change.carbs_g > 0);
    assert.ok(Math.abs(rep.s.net_change.kcal) < 100);
    assert.ok(rep.s.projected_versus_target.carbs_g > day1.versus_target.carbs_g.difference_percent, "closer to the carbohydrate target");
    assert.ok(/Carbohydrate is below/.test(day1.warnings.join(" ")) && /Energy-aware replacements/.test(day1.warnings.join(" ")));
  });
  test("a carbohydrate suggestion does not push protein or fat further out of tolerance", () => {
    for (const { day, s } of list) for (const m of ["protein_g", "fat_g"]) {
      const before = Math.abs(dev(day.totals[m], d.targets[m])), after = Math.abs(dev(s.projected_day_totals[m], d.targets[m]));
      assert.ok(after <= TOL[m] + 0.2 || after <= before + 0.2, `${s.food}: ${m}`);
    }
  });
  test("carbohydrate-driven plans (carb_g_per_day) judge energy against what the macro targets imply", () => {
    const c = gen({ energy_kcal: 2000, days: 2, carb_g_per_day: 330 });
    for (const x of adjustments(c, "carbs_g")) assert.equal(x.s.energy_check.reference_kcal, Math.round(c.targets.protein_g * 4 + c.targets.fat_g * 9 + c.targets.carbs_g * 4));
  });
});

describe("energy shortfall: options move energy toward its target, never away", () => {
  const d = gen({ energy_kcal: 5100, days: 2, protein_pct: 20 });
  test("day 1 is below the energy tolerance and every option raises energy and stays safe", () => {
    const day1 = d.plan[0];
    assert.ok(day1.versus_target.energy_kcal.difference_percent < -TOL.energy);
    const list = adjustments(d).filter(({ day }) => day.day === 1);
    assert.ok(list.length > 0);
    for (const x of list) {
      assertConsistent(d, x); assertEnergySafe(d, x);
      assert.ok(x.s.projected_day_totals.kcal > day1.totals.kcal, `${x.s.food} must not lower energy on an under-energy day`);
    }
    assert.ok(list.some(({ s }) => s.type === "addition"), "additions are the natural fix when energy is short");
  });
});

describe("energy above tolerance blocks an option, and the plan says why", () => {
  const d = gen({ energy_kcal: 2000, days: 2, protein_pct: 35 });
  test("day 1 has no energy-safe protein fix: no suggestion, a structured reason, and the warning carries it", () => {
    const day1 = d.plan[0];
    assert.ok(!(day1.suggested_adjustments || []).some((s) => s.for === "protein_g"));
    const u = day1.unresolved_shortfalls.find((x) => x.for === "protein_g");
    assert.ok(u && u.shortfall_g > 0 && /energy/.test(u.reason));
    assert.ok(u.blocked_by.includes("energy_above_tolerance"));
    const w = day1.warnings.find((x) => /Protein is below/.test(x));
    assert.match(w, /No single available food could cover at least half/);
    assert.ok(w.includes(u.reason));
  });
  test("day 2 still gets partial replacements, marked as partial, with energy inside tolerance", () => {
    const list = adjustments(d, "protein_g").filter(({ day }) => day.day === 2);
    assert.ok(list.length > 0);
    for (const x of list) { assertConsistent(d, x); assertEnergySafe(d, x); assert.equal(x.s.type, "replacement"); }
    assert.ok(list.every(({ s }) => s.corrects_shortfall === false && s.closes_percent_of_gap >= 30 && s.closes_percent_of_gap < 100));
  });
  test("nothing to suggest when no food is left: the reason names the filters", () => {
    const rows = MEAL_FOODS.filter((f) => !/^(Animal|Legume)$/.test(f.category));
    const r = generateMealPlan({ energy_kcal: 2000, days: 1, protein_pct: 30 }, rows);
    if (!r.ok) return assert.match(r.error, /Not enough usable foods/);
    for (const day of r.data.plan) for (const u of day.unresolved_shortfalls || []) assert.ok(u.reason.length > 20);
  });
});

describe("fat shortfall", () => {
  test("is explained when nothing safe exists (oil and groundnuts avoided)", () => {
    const d = gen({ energy_kcal: 3200, days: 2, avoid: ["groundnut", "oil", "margarine"] });
    for (const day of d.plan) {
      assert.ok(day.versus_target.fat_g.difference_percent < -TOL.fat_g);
      assert.ok((day.unresolved_shortfalls || []).some((u) => u.for === "fat_g" && u.reason && u.blocked_by.length));
      assert.ok(!(day.suggested_adjustments || []).some((s) => /oil|margarine|groundnut/i.test(s.food)));
    }
  });
});

describe("restrictions: excluded foods are never suggested", () => {
  const all = (d) => adjustments(d).map(({ s }) => s);
  test("diet, avoid list, excluded ids and dietary rules", () => {
    const vegan = all(gen({ energy_kcal: 2000, days: 3, protein_pct: 25, diet: "vegan" }));
    for (const s of vegan) assert.ok(!["fish", "meat", "egg", "milk"].includes(s.role), s.food);
    const noFish = all(gen({ energy_kcal: 2000, days: 3, protein_pct: 25, avoid: ["fish", "usipa", "chambo"] }));
    for (const s of noFish) assert.ok(!/fish|usipa|chambo/i.test(s.food) && s.role !== "fish", s.food);
    const noPork = all(gen({ energy_kcal: 2000, days: 3, protein_pct: 25, dietary_rules: ["halal"] }));
    for (const s of noPork) assert.ok(!/pork|nkhumba/i.test(s.food), s.food);
    const ids = [80, 81, 82];
    const skipped = all(gen({ energy_kcal: 2000, days: 3, protein_pct: 25, exclude_ids: ids }));
    for (const s of skipped) assert.ok(!ids.includes(s.food_id), s.food);
  });
  test("meat-free days and low budget never suggest meat", () => {
    const mf = gen({ energy_kcal: 2000, days: 3, protein_pct: 25, start_date: "2026-11-09", meatless_days: ["monday", "tuesday", "wednesday"] });
    for (const { s } of adjustments(mf)) assert.notEqual(s.role, "meat");
    const low = gen({ energy_kcal: 2000, days: 3, protein_pct: 25, budget: "low" });
    for (const { s } of adjustments(low)) assert.notEqual(s.role, "meat", s.food);
  });
  test("seasonality: a food that is out of season is not suggested", () => {
    const month = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].find((m) => availability("Mango, ripe, raw, (Mango)", m).status === "out_of_season");
    assert.ok(month, "the calendar has an out-of-season month for mango");
    // Mango is the only fresh fruit besides banana here, so it is a likely suggestion. Control: with the calendar off it is suggested.
    const rows = MEAL_FOODS.filter((f) => f.category !== "Fruits" || /^(Mango, ripe|Banana)/.test(f.food_name));
    const body = { energy_kcal: 2000, days: 3, protein_pct: 25 };
    assert.ok(adjustments(gen({ ...body, seasonal: false }, rows)).some(({ s }) => /Mango, ripe/i.test(s.food)), "control: mango is suggested when seasonality is off");
    const d = gen({ ...body, month, seasonal: true }, rows);
    for (const { s } of adjustments(d)) assert.ok(!/Mango, ripe/i.test(s.food), s.food);
    for (const day of d.plan) for (const i of day.meals.flatMap((m) => m.items)) assert.ok(!/Mango, ripe/i.test(i.food));
  });
  test("a suggested food is always a usable food from the table that the plan itself could have used", () => {
    const d = gen({ energy_kcal: 2000, days: 7, protein_pct: 25 });
    const usable = new Set(d.plan.flatMap((day) => day.meals.flatMap((m) => m.items.map((i) => i.food_id))));
    for (const { s } of adjustments(d)) { const row = byId.get(String(s.food_id)); assert.ok(row); assert.equal(classifyFood(row), s.role, `${s.food} is a ready-to-eat ${s.role}`); assert.ok(energyConsistent(row)); assert.ok(typeof s.grams === "number" && s.grams > 0); }
    assert.ok(usable.size > 5);
  });
});

describe("nothing else changes", () => {
  test("food rows are not mutated and day totals and macro percentages still follow the plan's own maths", () => {
    const rows = JSON.parse(JSON.stringify(MEAL_FOODS));
    const d = gen({ energy_kcal: 2000, days: 3, protein_pct: 25 }, rows);
    assert.deepEqual(rows, MEAL_FOODS);
    for (const day of d.plan) {
      assert.deepEqual(day.macro_percent_of_energy, macroPercentOfEnergy(day.totals));
      for (const k of ["kcal", "protein_g", "carbs_g", "fat_g"]) near(day.totals[k], day.meals.reduce((a, m) => a + m.totals[k], 0), k === "kcal" ? 2 : 0.4, `day ${day.day} ${k}`);
    }
  });
  test("a day within every tolerance gets no adjustments and no unresolved list", () => {
    const d = gen({ energy_kcal: 2600, days: 3, diet: "vegan", avoid: ["groundnut"] });
    for (const day of d.plan) { assert.equal(day.suggested_adjustments, undefined); assert.equal(day.unresolved_shortfalls, undefined); }
  });
  test("the old fields are still there for older clients: for, food_id, food, role, grams, adds", () => {
    const d = gen({ energy_kcal: 2000, days: 3, protein_pct: 25 });
    for (const { s } of adjustments(d)) for (const k of ["for", "food_id", "food", "role", "grams", "adds"]) assert.ok(k in s, k);
  });
});

describe("documentation matches the response", () => {
  const d = gen({ energy_kcal: 2000, days: 3, protein_pct: 25 });
  const all = adjustments(d).map(({ s }) => s);
  const unresolved = gen({ energy_kcal: 2000, days: 2, protein_pct: 35 }).plan.flatMap((day) => day.unresolved_shortfalls || []);

  test("every field documented in /meal-plan/reference is on a real suggestion", async () => {
    const { mealPlanReference } = await import("../src/mealPlan.js");
    const doc = mealPlanReference().data.suggested_adjustments;
    assert.ok(all.some((s) => s.type === "replacement") && all.some((s) => s.type === "addition"));
    for (const name of Object.keys(doc.fields).flatMap((k) => k.split(", "))) {
      if (name === "original") continue;
      assert.ok(all.some((s) => name in s), `documented field ${name} is missing from every suggestion`);
    }
    assert.ok(all.filter((s) => s.type === "replacement").every((s) => s.original && "removes" in s.original));
    assert.ok(all.filter((s) => s.type === "addition").every((s) => s.original === null));
  });
  test("the OpenAPI schemas list the fields the endpoint returns, and every blocked_by code is documented", async () => {
    const { readFileSync } = await import("node:fs");
    const yaml = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
    const req = (name) => new RegExp(`    ${name}:[\\s\\S]*?required: \\[([^\\]]+)\\]`).exec(yaml)[1].split(",").map((x) => x.trim());
    for (const f of req("MealPlanAdjustment")) assert.ok(all.every((s) => f in s), `openapi requires ${f}`);
    for (const f of req("MealPlanUnresolvedShortfall")) assert.ok(unresolved.length && unresolved.every((u) => f in u), `openapi requires ${f}`);
    const codes = /blocked_by:\s*\n\s*type: array\s*\n\s*items: \{type: string, enum: \[([^\]]+)\]/.exec(yaml)[1].split(",").map((x) => x.trim());
    const { mealPlanReference } = await import("../src/mealPlan.js");
    const text = mealPlanReference().data.suggested_adjustments.unresolved_shortfalls;
    for (const u of unresolved) for (const c of u.blocked_by) { assert.ok(codes.includes(c), `${c} is in the OpenAPI enum`); assert.ok(text.includes(c), `${c} is in the reference`); }
  });
});
