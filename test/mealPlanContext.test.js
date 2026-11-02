import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { generateMealPlan, parseMealPlanRequest, mealPlanReference } from "../src/mealPlan.js";
import { parseMonth, seasonOfMonth, availability, localName, SEASONAL_RULES, MEAL_LABELS } from "../src/mealPlanContext.js";
import { MEAL_FOODS } from "./helpers/mealFoods.js";

describe("calendar helpers", () => {
  test("parseMonth", () => {
    assert.equal(parseMonth(11), 11);
    assert.equal(parseMonth("11"), 11);
    assert.equal(parseMonth("nov"), 11);
    assert.equal(parseMonth("November"), 11);
    for (const bad of [0, 13, "x", "", null, 1.5]) assert.equal(parseMonth(bad), null);
  });
  test("seasonOfMonth follows the Malawian calendar", () => {
    assert.equal(seasonOfMonth(1).lean_season, "peak lean season");
    assert.equal(seasonOfMonth(7).season, "cool dry");
    assert.equal(seasonOfMonth(10).season, "hot dry");
    assert.match(seasonOfMonth(12).season, /rainy/);
    assert.match(seasonOfMonth(4).harvest, /harvest/);
  });
  test("availability: hard season, peak, preserved, unlisted", () => {
    assert.equal(availability("Mango, ripe, raw, (Mango)", 7).status, "out_of_season");
    assert.equal(availability("Mango, ripe, raw, (Mango)", 11).status, "peak");
    assert.equal(availability("Mango, ripe, raw, (Mango)", 1).status, "in_season");
    assert.equal(availability("Mango, ripe, raw, (Mango)", 9).status, "in_season");
    assert.equal(availability("Mango, dried", 7).status, "available");
    assert.equal(availability("Leaves, amaranth, boiled, (Bonongwe)", 8).status, "out_of_season");
    assert.equal(availability("Leaves, amaranth, dried, (Bonongwe wouma)", 8).status, "available");
    assert.equal(availability("Leaves, amaranth, boiled, (Bonongwe)", 1).status, "peak");
    assert.equal(availability("Leaves, pumpkin, boiled, (Nkhwani)", 11).status, "peak");
    assert.equal(availability("Leaves, pumpkin, boiled, (Nkhwani)", 7).status, "available");
    assert.equal(availability("Sweet potato, boiled, (Mbatata)", 4).status, "peak");
    assert.equal(availability("Leaves, sweet potato, boiled", 4).listed, false);
    assert.equal(availability("Cassava, boiled", 7).listed, true);
    assert.equal(availability("Something else, boiled", 7).listed, false);
    assert.equal(availability("Mango, ripe, raw", null).listed, false);
    assert.equal(availability("Maize, green, boiled", 10).status, "out_of_season");
    assert.ok(SEASONAL_RULES.every((r) => r.confidence));
  });
  test("localName takes the last bracket", () => {
    assert.equal(localName("Cassava thick porridge, (Nsima ya kondowole)"), "Nsima ya kondowole");
    assert.equal(localName("Beans, boiled, (Nyemba zowilitsa), Calculated"), "Nyemba zowilitsa");
    assert.equal(localName("Plain name"), null);
  });
  test("Chichewa meal names", () => {
    assert.equal(MEAL_LABELS.ny.lunch, "Chakudya cha masana");
    assert.equal(MEAL_LABELS.ny.breakfast, "Chakudya cha m'mawa");
    assert.equal(MEAL_LABELS.ny.dinner, "Chakudya cha madzulo");
  });
});

describe("request validation", () => {
  const err = (body) => parseMealPlanRequest({ energy_kcal: 2000, ...body }).error;
  test("rejects bad season and culture inputs", () => {
    assert.match(err({ start_date: "11/09/2026" }), /start_date/);
    assert.match(err({ start_date: "2026-13-45" }), /start_date/);
    assert.match(err({ month: "smarch" }), /month/);
    assert.match(err({ seasonal: "yes" }), /seasonal/);
    assert.match(err({ region: "mars" }), /region/);
    assert.match(err({ staple_preference: "wheat" }), /staple_preference/);
    assert.match(err({ dietary_rules: ["vegan_pork"] }), /dietary_rules/);
    assert.match(err({ meatless_days: ["wednesday"] }), /start_date/);
    assert.match(err({ meatless_days: ["funday"], start_date: "2026-11-02" }), /weekday/);
    assert.match(err({ ramadan: "yes" }), /ramadan/);
    assert.match(err({ language: "fr" }), /language/);
    assert.match(err({ budget: "rich" }), /budget/);
    assert.match(err({ staple_pattern: "rice" }), /staple_pattern/);
  });
  test("month comes from start_date, month, then the clock (Malawi time)", () => {
    assert.equal(parseMealPlanRequest({ energy_kcal: 2000, start_date: "2026-11-09" }).data.context.month, 11);
    assert.equal(parseMealPlanRequest({ energy_kcal: 2000, month: "Jul" }).data.context.month, 7);
    assert.equal(parseMealPlanRequest({ energy_kcal: 2000 }, { now: new Date("2026-06-30T23:00:00Z") }).data.context.month, 7); // 01:00 on 1 July in Malawi
    assert.equal(parseMealPlanRequest({ energy_kcal: 2000 }).data.context.month, null);
  });
});

describe("seasonal plans", () => {
  const plan = (body, opts) => { const r = generateMealPlan({ energy_kcal: 2000, ...body }, MEAL_FOODS, opts); assert.equal(r.ok, true, r.error); return r.data; };
  const foods = (d) => d.plan.flatMap((x) => x.meals.flatMap((m) => m.items.map((i) => i.food)));

  test("July: no mango and no fresh amaranth, but dried amaranth is allowed", () => {
    const d = plan({ month: "July" });
    assert.equal(foods(d).some((f) => /mango/i.test(f)), false);
    assert.equal(foods(d).some((f) => /amaranth, boiled/i.test(f)), false);
    assert.ok(d.foods_used.rows_left_out.out_of_season >= 3);
    assert.equal(d.season.months[0].season, "cool dry");
    assert.ok(d.season.months[0].foods_left_out_as_out_of_season >= 3);
    assert.match(d.season.advice, /Stocks are usually better/);
    assert.ok(d.season.sources.length >= 4);
  });
  test("January is lean season and rainy-season foods are in the pool", () => {
    const d = plan({ month: 1 });
    assert.match(d.season.advice, /lean season/);
    assert.ok(d.foods_used.pool_size.veg >= 5);
    assert.equal(d.foods_used.rows_left_out.out_of_season, 1); // green maize is out of season; mango and amaranth are in season in January
  });
  test("peak foods come first and are labelled", () => {
    const d = plan({ month: "November", days: 1 });
    const lunchVeg = d.plan[0].meals.find((m) => m.meal === "lunch").items.find((i) => i.role === "veg");
    assert.equal(lunchVeg.availability, "peak season");
  });
  test("seasonal:false ignores the calendar", () => {
    const d = plan({ month: "July", seasonal: false });
    assert.equal(d.foods_used.rows_left_out.out_of_season, 0);
    assert.equal(d.season.applied, false);
  });
  test("no month and no clock: calendar not applied, and says why", () => {
    const d = plan({});
    assert.equal(d.season.applied, false);
    assert.match(d.season.reason, /month/);
    assert.equal(plan({}, { now: new Date("2026-07-15T10:00:00Z") }).season.months[0].month_name, "July");
  });
  test("start_date labels days and moves the season on across a month change", () => {
    const d = plan({ start_date: "2026-10-30", days: 4 });
    assert.deepEqual(d.plan.map((x) => x.date), ["2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02"]);
    assert.deepEqual(d.plan.map((x) => x.weekday), ["friday", "saturday", "sunday", "monday"]);
    assert.deepEqual(d.plan.map((x) => x.month), ["October", "October", "November", "November"]);
    assert.equal(d.season.months.length, 2);
    assert.equal(d.dietary_assessment_payload.days[0].date, "2026-10-30");
  });
});

describe("cultural options", () => {
  const plan = (body, rows = MEAL_FOODS) => { const r = generateMealPlan({ energy_kcal: 2000, month: 3, ...body }, rows); assert.equal(r.ok, true, r.error); return r.data; };
  const items = (d) => d.plan.flatMap((x) => x.meals.flatMap((m) => m.items));
  const meals = (d, name) => d.plan.map((x) => x.meals.find((m) => m.meal === name));

  test("region sets a staple tendency; the person's choice overrides it", () => {
    const north = plan({ region: "north" });
    assert.equal(north.culture.staple_preference, "cassava");
    assert.match(north.culture.staple_preference_source, /regional tendency/);
    assert.ok(items(north).filter((i) => i.role === "nsima").every((i) => /cassava/i.test(i.food)));
    const override = plan({ region: "north", staple_preference: "maize" });
    assert.equal(override.culture.staple_preference_source, "supplied");
    assert.ok(items(override).filter((i) => i.role === "nsima").every((i) => /maize/i.test(i.food)));
    assert.equal(plan({ region: "central" }).culture.staple_preference, "maize");
  });
  test("lake regions put fish first in the relish rotation", () => {
    const d = plan({ region: "lakeshore" });
    assert.equal(meals(d, "lunch")[0].items.find((i) => ["fish", "legume", "meat", "egg"].includes(i.role)).role, "fish");
  });
  test("sorghum or millet is used when present; a missing staple falls back with a warning", () => {
    const d = plan({ staple_preference: "sorghum_millet" });
    assert.ok(items(d).filter((i) => i.role === "nsima").every((i) => /sorghum/i.test(i.food)));
    const without = MEAL_FOODS.filter((r) => r.id !== 33);
    const w = plan({ staple_preference: "sorghum_millet" }, without);
    assert.equal(w.culture.staple_found_in_foods_table, false);
    assert.ok(w.warnings.some((x) => /sorghum or millet nsima/.test(x)));
    assert.ok(items(w).some((i) => i.role === "nsima"));
  });
  test("nsima at both main meals by default; varied alternates the dinner staple", () => {
    const d = plan({});
    assert.ok(meals(d, "dinner").every((m) => m.items.some((i) => i.role === "nsima")));
    const v = plan({ staple_pattern: "varied" });
    assert.ok(meals(v, "dinner").some((m) => !m.items.some((i) => i.role === "nsima")));
  });
  test("halal and no_pork leave out pork; no_beef leaves out beef but keeps milk", () => {
    assert.ok(items(plan({})).length > 0);
    for (const rule of ["halal", "no_pork"]) assert.equal(items(plan({ dietary_rules: [rule] })).some((i) => /pork/i.test(i.food)), false);
    const nb = plan({ dietary_rules: ["no_beef"] });
    assert.equal(items(nb).some((i) => /beef/i.test(i.food)), false);
    assert.ok(nb.culture.notes.some((n) => /Milk is still used/.test(n)));
    assert.ok(plan({ dietary_rules: ["halal"] }).culture.notes.some((n) => /halal/.test(n)));
  });
  test("meatless days: no meat on those weekdays, fish still allowed", () => {
    const d = plan({ start_date: "2026-11-02", meatless_days: ["wednesday", "friday"], days: 7 });
    const free = d.plan.filter((x) => x.meat_free_day);
    assert.deepEqual(free.map((x) => x.weekday), ["wednesday", "friday"]);
    for (const day of free) assert.equal(day.meals.flatMap((m) => m.items).some((i) => i.role === "meat"), false);
  });
  test("Ramadan: suhoor, iftar, dinner, late snack, still on target", () => {
    const d = plan({ ramadan: true, meals_per_day: 3 });
    assert.deepEqual(d.plan[0].meals.map((m) => m.meal), ["suhoor", "iftar", "dinner", "late_snack"]);
    for (const day of d.plan) assert.ok(Math.abs(day.versus_target.energy_kcal.difference_percent) <= 8, `${day.versus_target.energy_kcal.difference_percent}`);
    assert.ok(d.culture.notes.some((n) => /Ramadan pattern/.test(n)));
    assert.ok(d.notes.some((n) => /meals_per_day is ignored/.test(n)));
    assert.ok(d.plan[0].meals[0].items.some((i) => i.role === "nsima"));
  });
  test("Chichewa labels and local food names", () => {
    const d = plan({ language: "ny", days: 1 });
    assert.deepEqual(d.plan[0].meals.slice(0, 2).map((m) => m.label), ["Chakudya cha m'mawa", "Chakudya cha masana"]);
    assert.ok(items(d).some((i) => i.local_name && /Nsima/.test(i.local_name)));
    assert.equal(plan({ days: 1 }).plan[0].meals[0].label, "Breakfast");
  });
  test("low budget: no meat; beans, fish, eggs and groundnuts carry the protein", () => {
    const d = plan({ budget: "low" });
    assert.equal(items(d).some((i) => i.role === "meat"), false);
    assert.ok(items(d).some((i) => i.role === "legume"));
    assert.ok(d.culture.notes.some((n) => /Low budget/.test(n)));
  });
  test("culture block always asks the person and respects local foods", () => {
    const d = plan({});
    assert.equal(d.culture.ask_the_person.length, 5);
    assert.ok(d.culture.notes.some((n) => /not as second best/.test(n)));
    assert.ok(d.culture.notes.some((n) => /broad tendencies/.test(n)));
  });
  test("reference documents the new inputs and the calendar", () => {
    const ref = mealPlanReference().data;
    for (const k of ["start_date", "month", "seasonal", "region", "staple_preference", "staple_pattern", "dietary_rules", "meatless_days", "ramadan", "language", "budget"]) assert.ok(ref.input[k], k);
    assert.ok(ref.seasonal_calendar.some((r) => r.id === "mango" && r.left_out_outside_months.includes("July") === false));
    assert.match(ref.seasonal_limits, /not measured data/);
  });
});
