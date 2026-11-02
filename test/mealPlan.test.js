import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { classifyFood, energyConsistent, buildPool, parseMealPlanRequest, generateMealPlan, macroPercentOfEnergy, mealPlanReference, ROLES, NUTRIENTS } from "../src/mealPlan.js";
import { MEAL_FOODS } from "./helpers/mealFoods.js";

const row = (food_name, category, kcal = 100, p = 3, c = 15, f = 2) => ({ id: 1, food_name, category, kcal, protein_g: p, carbs_g: c, fat_g: f });

describe("classifyFood", () => {
  const cases = [
    ["Maize thick porridge, refined flour, (Nsima ya ufa oyera)", "Staples", "nsima"],
    ["Cassava thick porridge, (Nsima ya kondowole)", "Staples", "nsima"],
    ["Maize porridge, thin, (Phala la chimanga)", "Staples", "porridge"],
    ["{(Flour, wheat, white, unfortified, raw, (Ufa wa tirigu)}*", "Staples", null],
    ["Sweet potato, orange-fleshed, boiled, (Mbatata)", "Staples", "root"],
    ["Sweet potato, raw", "Staples", null],
    ["Leaves, cassava, boiled, Manihot esculenta, (Ntapasha)", "Vegetables", "veg"],
    ["Leaves, rape, raw, (Lepu)", "Vegetables", null],
    ["Tomato, stewed, (Phwetekere)", "Vegetables", "veg"],
    ["Beans, common, boiled, (Nyemba)", "Legume", "legume"],
    ["Beans, dry, raw, (Nyemba)", "Legume", null],
    ["Groundnuts, roasted, (Mtedza)", "Legume", "nut"],
    ["Fish, chambo, stewed, (Chambo)", "Animal", "fish"],
    ["Fish, small, dried, fried, (Usipa)", "Animal", "fish"],
    ["Meat, goat, raw, (Mbuzi)", "Animal", null],
    ["Insects, caterpillars, cooked, (Mphalabungu)", "Animal", "meat"],
    ["Egg, chicken, boiled, (Dzira)", "Animal", "egg"],
    ["Egg, chicken, raw", "Animal", null],
    ["Milk, cow, whole, fresh, (Mkaka)", "Animal", "milk"],
    ["Milk, powder, whole", "Animal", null],
    ["Banana, ripe, raw, (Nthochi)", "Fruits", "fruit"],
    ["Mango, dried, (Mango wouma)", "Fruits", null],
    ["Cooking oil, vegetable, (Mafuta)", "Fats and Oils", "oil"],
    ["Rice, white, cooked, (Mpunga)", "Staples", "grain"],
    ["Banana fritters, (Zitumbuwa)", "Staples", "baked"],
    ["Sweet potatoes, boiled, with groundnut flour, (Futali wa mbatata yakholowa)", "Staples", "root"],
    ["Maize soft porridge, whole flour, with groundnut flour, (Phala la mgaiwa lothila nsinjilo)", "Staples", "porridge"],
    ["Groundnut flour, raw", "Legume", null],
    ["Infant cereal, maize-soya, prepared", "Baby foods", null],
    ["Something unknown", "Miscellaneous", null],
  ];
  for (const [name, cat, role] of cases) test(`${name} -> ${role}`, () => assert.equal(classifyFood(row(name, cat)), role));
});

describe("energyConsistent", () => {
  test("accepts matching energy, rejects a typo, counts fibre", () => {
    assert.equal(energyConsistent(row("a", "Staples", 85, 1.8, 16.7, 0.7)), true);
    assert.equal(energyConsistent(row("a", "Staples", 300, 0.5, 5, 0.1)), false);
    assert.equal(energyConsistent({ kcal: 77, protein_g: 4.1, carbs_g: 6.7, fat_g: 0.4, fiber_g: 7.5 }), true);
    assert.equal(energyConsistent({ kcal: 50, protein_g: null, carbs_g: 5, fat_g: 1 }), false);
    assert.equal(energyConsistent({ kcal: 10, protein_g: 0.1, carbs_g: 0.5, fat_g: 0 }), true);
  });
});

describe("buildPool", () => {
  test("drops raw, baby and mismatched rows and counts them", () => {
    const { pool, excluded } = buildPool(MEAL_FOODS);
    assert.ok(pool.nsima.length >= 4);
    assert.equal(pool.veg.some((f) => /rape/i.test(f.name)), false);
    assert.equal(pool.nsima.some((f) => f.name.startsWith("{")), false);
    assert.equal(excluded.energy_mismatch, 1);
    assert.ok(excluded.not_ready_or_unknown >= 5);
  });
  test("cooking oil is chosen before margarine", () => {
    const rows = [{ id: 1, food_name: "Margarine, brick", category: "Fats and Oils", kcal: 717, protein_g: 0.2, carbs_g: 0.7, fat_g: 81 }, { id: 2, food_name: "Cooking oil, vegetable", category: "Fats and Oils", kcal: 884, protein_g: 0, carbs_g: 0, fat_g: 100 }];
    assert.equal(buildPool(rows).pool.oil[0].id, 2);
  });
  test("vegetarian, vegan, avoid and exclude_ids", () => {
    assert.equal(buildPool(MEAL_FOODS, { diet: "vegetarian" }).pool.fish.length, 0);
    assert.ok(buildPool(MEAL_FOODS, { diet: "vegetarian" }).pool.egg.length > 0);
    const vegan = buildPool(MEAL_FOODS, { diet: "vegan" }).pool;
    assert.equal(vegan.egg.length + vegan.milk.length + vegan.meat.length + vegan.fish.length, 0);
    assert.equal(buildPool(MEAL_FOODS, { avoid: ["Groundnut"] }).pool.nut.length, 0);
    assert.equal(buildPool(MEAL_FOODS, { exclude_ids: [84] }).pool.egg.some((f) => f.id === 84), false);
  });
});

describe("parseMealPlanRequest", () => {
  const err = (body) => parseMealPlanRequest(body).error;
  test("needs an energy source and valid options", () => {
    assert.match(err({}), /energy_kcal/);
    assert.match(err([]), /JSON object/);
    assert.match(err({ energy_kcal: 500 }), /800 to 6000/);
    assert.match(err({ energy_kcal: 2000, days: 8 }), /1 to 7/);
    assert.match(err({ energy_kcal: 2000, meals_per_day: 6 }), /3 \(breakfast/);
    assert.match(err({ energy_kcal: 2000, diet: "keto" }), /omnivore/);
    assert.match(err({ energy_kcal: 2000, avoid: "fish" }), /list of up to 20/);
    assert.match(err({ energy_kcal: 2000, protein_g_per_kg: 1.2 }), /weight_kg/);
    assert.match(err({ energy_kcal: 2000, fat_pct: 60 }), /fat_pct/);
    assert.match(err({ energy_kcal: 2000, energy_adjust_kcal: -1400 }), /below 800/);
    assert.match(err({ energy_kcal: 2000, carb_g_per_day: 10 }), /carb_g_per_day/);
    assert.match(err({ energy_kcal: 2000, max_sodium_mg: -1 }), /max_sodium_mg/);
    assert.match(err({ energy_kcal: 2000, protein_pct: 40 }), /protein_pct/);
  });
  test("refuses children under 2", () => {
    assert.match(err({ energy_kcal: 900, age_years: 1 }), /2 years/);
    assert.match(err({ energy_kcal: 900, age_months: 10 }), /2 years/);
  });
  test("targets: protein and fat from percentages, carbs the remainder", () => {
    const t = parseMealPlanRequest({ energy_kcal: 2000 }).data.targets;
    assert.deepEqual([t.protein_g, t.fat_g, t.carbs_g], [75, 55.6, 300]);
    const kg = parseMealPlanRequest({ energy_kcal: 2000, weight_kg: 60, protein_g_per_kg: 1.2 }).data.targets;
    assert.equal(kg.protein_g, 72);
    assert.equal(parseMealPlanRequest({ energy_kcal: 2000, energy_adjust_kcal: -500 }).data.targets.energy_kcal, 1500);
  });
  test("energy from the energy engine", () => {
    const r = parseMealPlanRequest({ sex: "female", age_years: 28, weight_kg: 60, height_cm: 160, pal_category: "low_active" });
    assert.equal(r.ok, true);
    assert.ok(r.data.targets.energy_kcal > 1700 && r.data.targets.energy_kcal < 2500);
    assert.match(r.data.targets.energy_source, /energy engine/);
    assert.match(parseMealPlanRequest({ sex: "female", age_years: 28 }).error, /energy target/);
  });
  test("carbohydrate mode notes the energy it implies", () => {
    const r = parseMealPlanRequest({ energy_kcal: 1900, carb_g_per_day: 180 });
    assert.equal(r.data.carbMode, true);
    assert.equal(r.data.targets.carbs_g, 180);
    assert.ok(r.data.notes.some((n) => /Carbohydrate is the target/.test(n)));
  });
});

describe("generateMealPlan", () => {
  const plan = (body) => { const r = generateMealPlan(body, MEAL_FOODS); assert.equal(r.ok, true, r.error); return r.data; };
  const flat = (d) => d.plan.flatMap((x) => x.meals.flatMap((m) => m.items));

  test("every day meets energy within 7%; protein within 12% or reported", () => {
    for (const energy of [1800, 2000, 2400, 3000]) {
      const d = plan({ energy_kcal: energy });
      assert.equal(d.plan.length, 7);
      for (const day of d.plan) {
        assert.ok(Math.abs(day.versus_target.energy_kcal.difference_percent) <= 7, `energy ${energy} day ${day.day}: ${day.versus_target.energy_kcal.difference_percent}`);
        const pd = Math.abs(day.versus_target.protein_g.difference_percent);
        assert.ok(pd <= 25, `protein ${energy} day ${day.day}`);
        if (pd > 12) assert.ok(day.warnings.some((w) => /Protein is/.test(w)), "a protein miss must be reported");
        if (Math.abs(day.versus_target.fat_g.difference_percent) > 20) assert.ok(day.warnings.some((w) => /Fat is/.test(w)));
      }
    }
  });
  test("very low energy: protein above target is reported, never hidden", () => {
    const d = plan({ energy_kcal: 1200 });
    const over = d.plan.filter((x) => Math.abs(x.versus_target.protein_g.difference_percent) > 10);
    for (const x of over) assert.ok(x.warnings.some((w) => /Protein is/.test(w)));
  });
  test("meals follow the pattern and portions stay inside limits", () => {
    const d = plan({ energy_kcal: 2000, days: 3, meals_per_day: 5 });
    assert.deepEqual(d.plan[0].meals.map((m) => m.meal), ["breakfast", "morning_snack", "lunch", "afternoon_snack", "dinner"]);
    for (const day of d.plan) {
      const lunch = day.meals.find((m) => m.meal === "lunch");
      assert.ok(lunch.items.some((i) => i.role === "nsima"));
      assert.ok(lunch.items.some((i) => ["legume", "fish", "meat", "egg"].includes(i.role)));
      assert.ok(lunch.items.some((i) => i.role === "veg"));
    }
    for (const i of flat(d)) { assert.ok(i.grams > 0 && i.grams <= 700, `${i.food} ${i.grams}`); assert.equal(Number.isInteger(i.grams), true); }
    assert.equal(plan({ energy_kcal: 2000, days: 1, meals_per_day: 3 }).plan[0].meals.length, 3);
  });
  test("variety: lunch and dinner proteins differ and foods rotate across the week", () => {
    const d = plan({ energy_kcal: 2000 });
    for (const day of d.plan) {
      const l = day.meals.find((m) => m.meal === "lunch").items.find((i) => ["legume", "fish", "meat", "egg"].includes(i.role));
      const n = day.meals.find((m) => m.meal === "dinner").items.find((i) => ["legume", "fish", "meat", "egg"].includes(i.role));
      assert.notEqual(l.food_id, n.food_id);
    }
    assert.ok(d.week.different_foods >= 20);
    assert.ok(new Set(d.plan.map((x) => x.meals[1].items[0].food_id)).size >= 3);
  });
  test("deterministic: the same request gives the same plan", () => {
    assert.deepEqual(plan({ energy_kcal: 2100, days: 4 }), plan({ energy_kcal: 2100, days: 4 }));
  });
  test("shopping list adds up and household measures are given where known", () => {
    const d = plan({ energy_kcal: 2000, days: 2 });
    const total = flat(d).reduce((a, i) => a + i.grams, 0);
    assert.equal(Math.round(d.week.shopping_list.reduce((a, g) => a + g.grams, 0)), total);
    assert.ok(flat(d).some((i) => /chipande/.test(i.household || "")));
  });
  test("vegan plan has no animal foods; avoid words are respected", () => {
    const v = plan({ energy_kcal: 1800, diet: "vegan", days: 7 });
    assert.equal(flat(v).some((i) => ["fish", "meat", "egg", "milk"].includes(i.role)), false);
    const a = plan({ energy_kcal: 1800, avoid: ["fish", "egg"] });
    assert.equal(flat(a).some((i) => /fish|egg/i.test(i.food)), false);
  });
  test("carbohydrate mode follows the carbohydrate target", () => {
    const d = plan({ energy_kcal: 1900, carb_g_per_day: 180 });
    assert.equal(d.options.carbohydrate_target_followed, true);
    for (const day of d.plan) assert.ok(Math.abs(day.versus_target.carbs_g.difference_percent) <= 10, `day ${day.day} ${day.versus_target.carbs_g.difference_percent}`);
  });
  test("limits are checked and flagged, not enforced", () => {
    const d = plan({ energy_kcal: 2000, days: 1, max_sodium_mg: 1 });
    assert.equal(d.plan[0].limit_checks.sodium_mg.within_limit, false);
    assert.ok(d.warnings.some((w) => /sodium_mg/.test(w)));
    assert.equal(plan({ energy_kcal: 2000, days: 1, max_sodium_mg: 9000 }).plan[0].limit_checks.sodium_mg.within_limit, true);
  });
  test("energy that portions cannot reach is reported, not hidden", () => {
    const d = plan({ energy_kcal: 4500, days: 1 });
    assert.ok(d.plan[0].warnings.some((w) => /Energy is below/.test(w)));
  });
  test("missing data is called out and the assessment payload has every nutrient", () => {
    const rows = MEAL_FOODS.map((r) => (r.id === 70 ? { ...r, iron_mg: null } : r));
    const d = generateMealPlan({ energy_kcal: 2000, days: 7 }, rows).data;
    assert.ok(d.data_gaps.iron_mg.foods_without_value.some((n) => /Beans, common/.test(n)));
    const intake = d.dietary_assessment_payload.days[0].intake;
    for (const k of NUTRIENTS) assert.equal(typeof intake[k], "number");
    assert.equal(d.dietary_assessment_payload.days.length, 7);
  });
  test("thin food tables still plan, with a warning; empty ones are refused", () => {
    const thin = MEAL_FOODS.filter((r) => [9, 40, 70, 100, 110].includes(r.id));
    const r = generateMealPlan({ energy_kcal: 1800, days: 2 }, thin);
    assert.equal(r.ok, true);
    assert.ok(r.data.warnings.some((w) => /No usable/.test(w)));
    assert.match(generateMealPlan({ energy_kcal: 1800 }, []).error, /Not enough usable foods/);
    assert.match(generateMealPlan({ energy_kcal: 1800, avoid: ["beans", "cowpeas", "pigeon", "fish", "usipa", "chicken", "beef", "egg", "milk", "insects", "groundnut", "soya", "pork"] }, MEAL_FOODS).error, /Not enough usable foods|./);
  });
  test("targets and sources are in the result; reference lists every role", () => {
    const d = plan({ energy_kcal: 2000, days: 1 });
    assert.equal(d.targets.energy_kcal, 2000);
    assert.ok(d.disclaimer && d.sources.length);
    const ref = mealPlanReference().data;
    assert.equal(ref.roles.length, ROLES.length);
  });
});

describe("macroPercentOfEnergy", () => {
  test("uses 4/4/9 with one shared denominator", () => {
    // 100 g protein = 400, 250 g carbohydrate = 1000, 70 g fat = 630, total 2030 kcal
    const m = macroPercentOfEnergy({ protein_g: 100, carbs_g: 250, fat_g: 70 });
    assert.equal(m.protein, 19.7);
    assert.equal(m.carbohydrate, 49.3);
    assert.equal(m.fat, 31);
    assert.ok(Math.abs(m.protein + m.carbohydrate + m.fat - 100) <= 0.2);
  });
  test("zero or missing macros give zeros, not NaN", () => {
    assert.deepEqual(macroPercentOfEnergy({}), { protein: 0, carbohydrate: 0, fat: 0 });
  });
  test("every day of a generated plan sums to about 100", () => {
    const r = generateMealPlan({ energy_kcal: 2000, days: 3 }, MEAL_FOODS);
    assert.equal(r.ok, true);
    for (const day of r.data.plan) {
      const m = day.macro_percent_of_energy;
      assert.ok(Math.abs(m.protein + m.carbohydrate + m.fat - 100) <= 0.3, JSON.stringify(m));
    }
  });
});

describe("targets match their energy percentages", () => {
  const targetsOf = (body) => { const r = generateMealPlan({ days: 1, ...body }, MEAL_FOODS); assert.equal(r.ok, true); return r.data.targets; };
  test("2000 kcal, 15% protein, 25% fat, rest carbohydrate", () => {
    const t = targetsOf({ energy_kcal: 2000 });
    assert.equal(t.protein_g, 75);
    assert.equal(t.fat_g, 55.6);
    assert.equal(t.carbs_g, 300);
    assert.match(t.carbs_source, /60%/);
  });
  test("P x 4 + C x 4 + F x 9 gives back the energy target", () => {
    for (const [energy_kcal, protein_pct, fat_pct] of [[1800, 12, 30], [2350, 18, 28], [2000, 15, 25], [1500, 20, 35]]) {
      const t = targetsOf({ energy_kcal, protein_pct, fat_pct });
      assert.ok(Math.abs(t.protein_g * 4 + t.carbs_g * 4 + t.fat_g * 9 - energy_kcal) <= 1.5, JSON.stringify(t));
    }
  });
});
