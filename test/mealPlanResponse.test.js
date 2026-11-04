// Regression tests for the accuracy and consistency of the /meal-plan/generate response, for two-day and seven-day plans:
// the summary label, the carbohydrate target flag, honest method text, household measures, and the below-target warnings.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { generateMealPlan, householdMeasure, HOUSEHOLD_TOLERANCE_PERCENT } from "../src/mealPlan.js";
import { MEAL_FOODS } from "./helpers/mealFoods.js";

const gen = (body) => { const r = generateMealPlan(body, MEAL_FOODS); assert.equal(r.ok, true, r.error); return r.data; };
const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: expected ${b} +/- ${tol}, got ${a}`);
const items = (d) => d.plan.flatMap((day) => day.meals.flatMap((m) => m.items));
const DAY_COUNTS = [2, 7];
const foodById = new Map(MEAL_FOODS.map((f) => [String(f.id), f]));

describe("summary label reflects the requested days", () => {
  for (const days of DAY_COUNTS) {
    test(`${days}-day plan`, () => {
      const d = gen({ energy_kcal: 2000, days });
      assert.equal(d.plan.length, days);
      assert.equal(d.summary.days, days);
      assert.equal(d.summary.label, `${days}-day plan: average per day`);
      assert.doesNotMatch(d.summary.label, /week/i);
    });
    test(`${days}-day average is the mean of the days`, () => {
      const d = gen({ energy_kcal: 2000, days });
      for (const k of ["kcal", "protein_g", "carbs_g", "fat_g"]) {
        const mean = d.plan.reduce((a, day) => a + day.totals[k], 0) / days;
        near(d.summary.average_per_day[k], mean, k === "kcal" ? 1 : 0.1, `${k} average`);
      }
    });
    test(`${days}-day: the old week block is kept, matches summary, and says what it covers`, () => {
      const d = gen({ energy_kcal: 2000, days });
      assert.deepEqual(d.week.average_per_day, d.summary.average_per_day);
      assert.deepEqual(d.week.shopping_list, d.summary.shopping_list);
      assert.equal(d.week.different_foods, d.summary.different_foods);
      assert.match(d.week.note, new RegExp(`${days} days`));
    });
  }
});

describe("carbohydrate_target_followed explains itself and matches the plan", () => {
  for (const days of DAY_COUNTS) {
    test(`${days} days, no carb_g_per_day: false, because energy drives the plan`, () => {
      const d = gen({ energy_kcal: 2000, days });
      assert.equal(d.options.carbohydrate_target_followed, false);
      const c = d.options.carbohydrate_target;
      assert.equal(c.mode, "remainder_of_energy");
      assert.equal(c.followed, false);
      assert.equal(c.target_g, d.targets.carbs_g);
      assert.match(c.reason, /no carb_g_per_day was sent/);
      assert.match(c.reason, /left after protein and fat/);
      near(c.average_g, d.plan.reduce((a, day) => a + day.totals.carbs_g, 0) / days, 0.1, "average carbs");
    });
    test(`${days} days, reachable carb_g_per_day: true only because every day is within tolerance`, () => {
      const d = gen({ energy_kcal: 1900, days, carb_g_per_day: 180 });
      const c = d.options.carbohydrate_target;
      assert.equal(c.mode, "supplied_g_per_day");
      const allWithin = d.plan.every((day) => Math.abs(day.versus_target.carbs_g.difference_percent) <= c.tolerance_percent);
      assert.equal(allWithin, true);
      assert.equal(d.options.carbohydrate_target_followed, true);
      assert.equal(c.followed, true);
    });
    test(`${days} days, unreachable carb_g_per_day: false, with the days named`, () => {
      const d = gen({ energy_kcal: 2500, days, carb_g_per_day: 800 });
      const off = d.plan.filter((day) => Math.abs(day.versus_target.carbs_g.difference_percent) > 10).map((day) => day.day);
      assert.ok(off.length > 0, "fixture should miss the carbohydrate target");
      assert.equal(d.options.carbohydrate_target_followed, false);
      assert.equal(d.options.carbohydrate_target.followed, false);
      for (const n of off) assert.ok(d.options.carbohydrate_target.reason.includes(String(n)), `reason names day ${n}`);
      assert.match(d.options.carbohydrate_target.reason, /portion limits/);
    });
  }
});

describe("method and target_check do not claim targets that were missed", () => {
  for (const days of DAY_COUNTS) {
    test(`${days} days, targets within tolerance: says so`, () => {
      const d = gen({ energy_kcal: 2000, days });
      const within = d.plan.every((day) => Math.abs(day.versus_target.energy_kcal.difference_percent) <= 7 && Math.abs(day.versus_target.protein_g.difference_percent) <= 10 && Math.abs(day.versus_target.carbs_g.difference_percent) <= 10 && Math.abs(day.versus_target.fat_g.difference_percent) <= 20);
      assert.equal(d.target_check.all_days_within_tolerance, within);
      if (within) assert.match(d.method, /every target was within its tolerance on every day/);
    });
    test(`${days} days, unreachable protein: method and target_check say it was missed`, () => {
      const d = gen({ energy_kcal: 2000, days, protein_pct: 35 });
      const short = d.plan.filter((day) => day.versus_target.protein_g.difference_percent < -10).length;
      assert.ok(short > 0, "fixture should miss the protein target");
      assert.equal(d.target_check.all_days_within_tolerance, false);
      assert.equal(d.target_check.by_nutrient.protein_g.days_outside_tolerance >= short, true);
      assert.match(d.method, new RegExp(`protein was more than 10% from its target on \\d+ of ${days} days`));
      assert.doesNotMatch(d.method, /every target was within its tolerance/);
    });
    test(`${days} days: the method never promises a target will be met`, () => {
      for (const body of [{ energy_kcal: 2000 }, { energy_kcal: 2000, protein_pct: 35 }, { energy_kcal: 1800, carb_g_per_day: 150 }]) {
        const d = gen({ ...body, days });
        assert.doesNotMatch(d.method, /so protein foods meet the protein target/);
        assert.match(d.method, /aims, not guarantees/);
      }
    });
    test(`${days} days: days_outside_tolerance agrees with versus_target`, () => {
      const d = gen({ energy_kcal: 2000, days, protein_pct: 30 });
      for (const [k, tol] of [["energy_kcal", 7], ["protein_g", 10], ["carbs_g", 10], ["fat_g", 20]]) {
        const n = d.plan.filter((day) => Math.abs(day.versus_target[k].difference_percent) > tol).length;
        assert.equal(d.target_check.by_nutrient[k].days_outside_tolerance, n, k);
      }
    });
  }
  test("with a carbohydrate target, energy is a result and is not checked", () => {
    assert.equal(gen({ energy_kcal: 1900, days: 2, carb_g_per_day: 180 }).target_check.by_nutrient.energy_kcal, undefined);
  });
});

describe("energy basis: macro_energy_kcal and the 4/4/9 note", () => {
  for (const days of DAY_COUNTS) {
    test(`${days} days: macro_energy_kcal is protein x 4 + carbohydrate x 4 + fat x 9`, () => {
      const d = gen({ energy_kcal: 2000, days });
      for (const day of d.plan) near(day.macro_energy_kcal, day.totals.protein_g * 4 + day.totals.carbs_g * 4 + day.totals.fat_g * 9, 1, `day ${day.day}`);
    });
  }
});

describe("household measures match their gram weights", () => {
  const ranges = {
    nsima: [100, 700, 5], porridge: [150, 500, 5], grain: [80, 350, 5], legume: [40, 250, 5], egg: [50, 150, 50],
    milk: [100, 400, 5], nut: [10, 80, 5], oil: [3, 30, 1], root: [80, 450, 5],
  };
  for (const [role, [lo, hi, step]] of Object.entries(ranges)) {
    test(`${role}: every portion from ${lo} to ${hi} g is within ${HOUSEHOLD_TOLERANCE_PERCENT}% of its measure`, () => {
      for (let g = lo; g <= hi; g += step) {
        const m = householdMeasure(role, g);
        assert.ok(m, `${role} ${g} g`);
        near(m.approx_g, m.quantity * m.unit_g, 0.1, `${role} ${g} g approx`);
        assert.ok(Math.abs((m.quantity * m.unit_g - g) / g) * 100 <= HOUSEHOLD_TOLERANCE_PERCENT + 1e-9, `${role} ${g} g shown as ${m.quantity} x ${m.unit} (${m.unit_g} g) is ${m.error_percent}% off`);
      }
    });
  }
  test("tablespoons: 1 = 15 g, 2 = 30 g, and small amounts use teaspoons of 5 g, not a half tablespoon", () => {
    assert.deepEqual([householdMeasure("oil", 15).quantity, householdMeasure("oil", 15).unit], [1, "tablespoon"]);
    assert.deepEqual([householdMeasure("oil", 30).quantity, householdMeasure("oil", 30).unit], [2, "tablespoon"]);
    const small = householdMeasure("oil", 3);
    assert.equal(small.unit, "teaspoon");
    assert.equal(small.unit_g, 5);
    assert.ok(small.approx_g < 7.5, "3 g must not be shown as half a tablespoon (7.5 g)");
    assert.equal(householdMeasure("oil", 5).unit, "teaspoon");
    assert.equal(householdMeasure("oil", 5).quantity, 1);
  });
  test("cups: 250 g of porridge or milk is 1 cup; 40 g of beans is a quarter cup, not half a cup", () => {
    assert.equal(householdMeasure("porridge", 250).quantity, 1);
    assert.equal(householdMeasure("milk", 250).quantity, 1);
    assert.equal(householdMeasure("milk", 500).quantity, 2);
    const beans = householdMeasure("legume", 40);
    assert.equal(beans.quantity, 0.25);
    assert.ok(beans.approx_g < 60, "40 g of beans must not be shown as half a cup (85 g)");
  });
  test("the unit weights imply a plausible density for a 250 mL cup, 15 mL tablespoon and 5 mL teaspoon", () => {
    const mL = { cup: 250, "cup (chikombe)": 250, tablespoon: 15, teaspoon: 5 };
    for (const role of ["porridge", "milk", "legume", "grain", "oil", "nut"]) {
      const m = householdMeasure(role, role === "oil" || role === "nut" ? 15 : 250);
      const density = m.unit_g / mL[m.unit];
      assert.ok(density >= 0.3 && density <= 1.3, `${role}: ${m.unit_g} g per ${mL[m.unit]} mL is ${density.toFixed(2)} g/mL`);
    }
  });
  for (const days of DAY_COUNTS) {
    test(`${days}-day plan: every household string agrees with the item's grams`, () => {
      const d = gen({ energy_kcal: 2000, days });
      const withHousehold = items(d).filter((i) => i.household);
      assert.ok(withHousehold.length > 5);
      for (const i of withHousehold) {
        const m = /^about ([\d\s/.]+) x (.+) \(([\d.]+) g\)$/.exec(i.household);
        assert.ok(m, i.household);
        const q = m[1].includes("/") ? m[1].trim().split(/\s+/).reduce((a, part) => a + (part.includes("/") ? Number(part.split("/")[0]) / Number(part.split("/")[1]) : Number(part)), 0) : Number(m[1]);
        const err = Math.abs((q * Number(m[3]) - i.grams) / i.grams) * 100;
        assert.ok(err <= HOUSEHOLD_TOLERANCE_PERCENT + 1e-6, `${i.food}: ${i.grams} g shown as "${i.household}" is ${err.toFixed(1)}% off`);
      }
    });
  }
});

describe("below-target protein and carbohydrate warnings name practical foods", () => {
  const PROTEIN_ROLES = ["legume", "fish", "meat", "egg", "milk", "nut"];
  const CARB_ROLES = ["root", "fruit", "baked", "nsima", "grain", "porridge"];
  const check = (d, key, roles, label) => {
    let seen = 0;
    for (const day of d.plan) {
      const gap = d.targets[key] - day.totals[key];
      for (const s of (day.suggested_adjustments || []).filter((x) => x.for === key)) {
        seen++;
        assert.ok(roles.includes(s.role), `${label}: ${s.role}`);
        const row = foodById.get(String(s.food_id));
        assert.ok(row, `${label}: food ${s.food_id} is in the foods table`);
        near(s.adds[key], (row[key] * s.grams) / 100, 0.1, `${label}: ${s.food} adds`);
        assert.ok(s.type === "addition" || s.type === "replacement", `${label}: ${s.food} is labelled`);
        // An addition must cover at least half of the gap. A replacement is limited by what it takes out, so it must net at least 30%.
        if (s.type === "addition") assert.ok(s.adds[key] >= gap * 0.5 - 0.1, `${label}: ${s.food} covers at least half of the ${gap} g gap`);
        else assert.ok(s.net_change[key] >= gap * 0.3 - 0.1, `${label}: ${s.food} nets at least 30% of the ${gap} g gap`);
        assert.ok(s.grams >= 5 && s.grams <= 350);
      }
    }
    return seen;
  };
  for (const days of DAY_COUNTS) {
    test(`${days} days: protein warning gives the gap in grams and foods that add protein`, () => {
      const d = gen({ energy_kcal: 2000, days, protein_pct: 35 });
      const ws = d.warnings.filter((w) => /Protein is below/.test(w));
      assert.ok(ws.length > 0);
      for (const w of ws) {
        assert.match(w, /\(\d+(\.\d)? g of \d+(\.\d)? g\)/);
        assert.ok(/Practical additions from the foods available for this plan \(gap/.test(w) || /No single available food could cover at least half/.test(w), w);
      }
      assert.ok(check(d, "protein_g", PROTEIN_ROLES, "protein") > 0, "at least one protein suggestion");
    });
    test(`${days} days: carbohydrate below its target is warned about, with foods that add carbohydrate`, () => {
      const d = gen({ energy_kcal: 2500, days, carb_g_per_day: 800 });
      const ws = d.warnings.filter((w) => /Carbohydrate is below/.test(w));
      assert.ok(ws.length > 0);
      for (const w of ws) assert.ok(/Practical additions/.test(w) || /No single available food/.test(w), w);
      check(d, "carbs_g", CARB_ROLES, "carbohydrate");
    });
  }
  test("suggestions respect the diet, the avoid list and meat-free days", () => {
    const vegan = gen({ energy_kcal: 2000, days: 2, protein_pct: 30, diet: "vegan" });
    for (const day of vegan.plan) for (const s of day.suggested_adjustments || []) assert.ok(!["fish", "meat", "egg", "milk"].includes(s.role), s.role);
    const noFish = gen({ energy_kcal: 2000, days: 2, protein_pct: 35, avoid: ["fish"] });
    for (const day of noFish.plan) for (const s of day.suggested_adjustments || []) assert.ok(!/fish/i.test(s.food) && s.role !== "fish", s.food);
    const meatless = gen({ energy_kcal: 2000, days: 2, protein_pct: 35, start_date: "2026-11-09", meatless_days: ["monday", "tuesday"] });
    for (const day of meatless.plan) for (const s of day.suggested_adjustments || []) assert.notEqual(s.role, "meat", `${day.weekday}`);
  });
  test("the 'at their portion limits' claim is only made for protein warnings", () => {
    const d = gen({ energy_kcal: 2000, days: 2, protein_pct: 35 });
    for (const w of d.warnings) if (/portion limits/.test(w) && /Protein/.test(w)) assert.match(w, /Protein is below/);
  });
  test("a day that already meets its energy target is warned that additions raise energy", () => {
    const d = gen({ energy_kcal: 2000, days: 2, protein_pct: 35 });
    assert.ok(d.warnings.some((w) => /Protein is below/.test(w) && /would take energy above it/.test(w)));
  });
});
