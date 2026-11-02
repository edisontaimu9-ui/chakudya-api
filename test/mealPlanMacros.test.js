// Regression tests for the meal-plan macronutrient targets and macro_percent_of_energy.
// Atwater factors: protein 4, carbohydrate 4, fat 9 kcal/g. Targets are rounded to 1 decimal and the
// percentages to 1 decimal, so the checks allow for that rounding.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { generateMealPlan, macroPercentOfEnergy } from "../src/mealPlan.js";
import { MEAL_FOODS } from "./helpers/mealFoods.js";

const GRAM_TOL = 0.05;      // targets are rounded to 1 decimal
const PCT_TOL = 0.15;       // each percentage is rounded to 1 decimal; three of them
const SUM_TOL = 0.3;        // percentages total within this of 100
const KCAL_TOL = 1.5;       // energy rebuilt from rounded grams

const near = (actual, expected, tol, label) => assert.ok(Math.abs(actual - expected) <= tol, `${label}: expected ${expected} +/- ${tol}, got ${actual}`);
const energyOf = (p, c, f) => p * 4 + c * 4 + f * 9;
const plan = (body) => { const r = generateMealPlan({ days: 3, ...body }, MEAL_FOODS); assert.equal(r.ok, true, r.error); return r.data; };

describe("macro targets: 2000 kcal, 15% protein, 25% fat, 60% carbohydrate", () => {
  const t = plan({ energy_kcal: 2000, protein_pct: 15, fat_pct: 25 }).targets;

  test("grams", () => {
    near(t.protein_g, 75, GRAM_TOL, "protein_g");
    near(t.fat_g, 55.6, GRAM_TOL, "fat_g");
    near(t.carbs_g, 300, GRAM_TOL, "carbs_g");
  });
  test("grams give back the stated percentages of energy", () => {
    near((t.protein_g * 4 * 100) / 2000, 15, PCT_TOL, "protein %");
    near((t.fat_g * 9 * 100) / 2000, 25, PCT_TOL, "fat %");
    near((t.carbs_g * 4 * 100) / 2000, 60, PCT_TOL, "carbohydrate %");
  });
  test("grams add back up to the energy target", () => {
    near(energyOf(t.protein_g, t.carbs_g, t.fat_g), 2000, KCAL_TOL, "kcal");
  });
  test("defaults are the same 15 / 25 / rest split", () => {
    const d = plan({ energy_kcal: 2000 }).targets;
    assert.deepEqual([d.protein_g, d.fat_g, d.carbs_g], [t.protein_g, t.fat_g, t.carbs_g]);
  });
  test("sources describe the split", () => {
    assert.equal(t.protein_source, "15% of energy");
    assert.equal(t.fat_source, "25% of energy");
    assert.match(t.carbs_source, /60%/);
  });
});

describe("macro targets stay consistent for other splits and energies", () => {
  const cases = [
    { energy_kcal: 2000, protein_pct: 20, fat_pct: 30, expect: [100, 66.7, 250] },
    { energy_kcal: 1800, protein_pct: 12, fat_pct: 30, expect: [54, 60, 261] },
    { energy_kcal: 2350, protein_pct: 18, fat_pct: 28, expect: [105.75, 73.1, 317.3] },
    { energy_kcal: 1500, protein_pct: 15, fat_pct: 35, expect: [56.25, 58.3, 187.5] },
  ];
  for (const c of cases) {
    test(`${c.energy_kcal} kcal, ${c.protein_pct}% protein, ${c.fat_pct}% fat`, () => {
      const t = plan({ energy_kcal: c.energy_kcal, protein_pct: c.protein_pct, fat_pct: c.fat_pct }).targets;
      near(t.protein_g, c.expect[0], 0.1, "protein_g");
      near(t.fat_g, c.expect[1], 0.1, "fat_g");
      near(t.carbs_g, c.expect[2], 0.1, "carbs_g");
      near(energyOf(t.protein_g, t.carbs_g, t.fat_g), c.energy_kcal, KCAL_TOL, "kcal");
    });
  }
  test("an energy adjustment moves every target and keeps them consistent", () => {
    const t = plan({ energy_kcal: 2000, energy_adjust_kcal: -500 }).targets;
    assert.equal(t.energy_kcal, 1500);
    near(energyOf(t.protein_g, t.carbs_g, t.fat_g), 1500, KCAL_TOL, "kcal");
  });
});

describe("macroPercentOfEnergy", () => {
  test("2000 kcal split gives 15 / 60 / 25 and totals about 100", () => {
    const m = macroPercentOfEnergy({ protein_g: 75, carbs_g: 300, fat_g: 55.6 });
    near(m.protein, 15, PCT_TOL, "protein");
    near(m.carbohydrate, 60, PCT_TOL, "carbohydrate");
    near(m.fat, 25, PCT_TOL, "fat");
    near(m.protein + m.carbohydrate + m.fat, 100, SUM_TOL, "total");
  });
  test("uses 4 / 4 / 9 on one shared denominator", () => {
    // 100 g protein = 400 kcal, 250 g carbohydrate = 1000 kcal, 70 g fat = 630 kcal, total 2030 kcal
    const m = macroPercentOfEnergy({ protein_g: 100, carbs_g: 250, fat_g: 70 });
    assert.deepEqual(m, { protein: 19.7, carbohydrate: 49.3, fat: 31 });
  });
  test("ignores the food table's own kcal (the original bug)", () => {
    const base = { protein_g: 75, carbs_g: 300, fat_g: 55.6 };
    assert.deepEqual(macroPercentOfEnergy({ ...base, kcal: 1700 }), macroPercentOfEnergy({ ...base, kcal: 2400 }));
    const m = macroPercentOfEnergy({ ...base, kcal: 1700 });
    near(m.protein + m.carbohydrate + m.fat, 100, SUM_TOL, "total");
  });
  test("one macronutrient only gives 100% for that one", () => {
    assert.deepEqual(macroPercentOfEnergy({ protein_g: 0, carbs_g: 0, fat_g: 50 }), { protein: 0, carbohydrate: 0, fat: 100 });
  });
  test("no energy or missing values give zeros, not NaN", () => {
    assert.deepEqual(macroPercentOfEnergy({}), { protein: 0, carbohydrate: 0, fat: 0 });
    assert.deepEqual(macroPercentOfEnergy({ protein_g: 0, carbs_g: 0, fat_g: 0 }), { protein: 0, carbohydrate: 0, fat: 0 });
  });
});

describe("macro_percent_of_energy in a generated 2000 kcal plan", () => {
  const data = plan({ energy_kcal: 2000, protein_pct: 15, fat_pct: 25, days: 4 });

  test("every day is present with all three percentages as numbers", () => {
    assert.equal(data.plan.length, 4);
    for (const day of data.plan) {
      for (const k of ["protein", "carbohydrate", "fat"]) assert.equal(typeof day.macro_percent_of_energy[k], "number", `day ${day.day} ${k}`);
    }
  });
  test("each day matches 4 / 4 / 9 worked out from that day's own totals", () => {
    for (const day of data.plan) {
      const { protein_g: p, carbs_g: c, fat_g: f } = day.totals;
      const total = energyOf(p, c, f);
      const m = day.macro_percent_of_energy;
      near(m.protein, (p * 4 * 100) / total, PCT_TOL, `day ${day.day} protein`);
      near(m.carbohydrate, (c * 4 * 100) / total, PCT_TOL, `day ${day.day} carbohydrate`);
      near(m.fat, (f * 9 * 100) / total, PCT_TOL, `day ${day.day} fat`);
    }
  });
  test("each day totals about 100%", () => {
    for (const day of data.plan) {
      const m = day.macro_percent_of_energy;
      near(m.protein + m.carbohydrate + m.fat, 100, SUM_TOL, `day ${day.day} total`);
    }
  });
  test("days land near the 15 / 60 / 25 split, which is a loose sanity check on the plan", () => {
    for (const day of data.plan) {
      const m = day.macro_percent_of_energy;
      near(m.protein, 15, 4, `day ${day.day} protein`);
      near(m.carbohydrate, 60, 8, `day ${day.day} carbohydrate`);
      near(m.fat, 25, 6, `day ${day.day} fat`);
    }
  });
});
