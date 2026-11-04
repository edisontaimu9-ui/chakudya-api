// Meal plan generator (v1.80.0): POST /meal-plan/generate, GET /meal-plan/reference.
// Pure functions, no I/O: the route in index.js reads the foods table (read only) and passes the rows in.
//
// What it does
//   1. Works out the day's targets: energy (sent, or from the energy engine in src/energyEngine.js), protein, fat and carbohydrate.
//   2. Keeps only foods that are eaten as they are listed (cooked, ready to eat or fresh fruit), classifies each into a role
//      (nsima, porridge, root, grain, baked, legume, fish, meat, egg, milk, nut, veg, fruit, oil) from its name and category,
//      and drops rows whose energy does not match their own protein, carbohydrate and fat (Atwater check).
//   3. Builds each day from Malawian meal patterns (porridge or root for breakfast, nsima with a relish of vegetables and a
//      protein dish for lunch and dinner, snacks of fruit, milk or groundnuts), rotating foods across the days.
//   4. Sizes the portions in grams so the day meets the targets: protein foods are scaled for protein, oil for fat, staples for
//      energy (or for carbohydrate when carb_g_per_day is sent), with groundnuts added only when staples cannot reach the energy.
//   5. Reports what was achieved against the targets, the nutrients the day supplies, a weekly shopping list, and a payload that
//      POST /dietary-assessment accepts for a full DRI check.
//
// Nothing here is a prescription. The foods and portions come from the Malawi Food Composition Table rows in the foods table, the targets
// from the same engines the rest of the API uses, and every figure is reported with the gap to its target. Limits for sodium, potassium
// and phosphorus are checked and flagged, not enforced: renal, diabetic and other therapeutic diets need the condition endpoints
// (/renal-nutrition/food-plan, /diabetes/exchange-plan) and a dietitian.

import { computeEnergyRequirements } from "./energyEngine.js";
import { availability, parseMonth, seasonOfMonth, REGIONS, STAPLE_PREFERENCES, STAPLE_PATTERNS, DIETARY_RULES, WEEKDAYS, MEAL_LABELS, localName, ASK_THE_PERSON, CULTURE_NOTES, SEASONAL_RULES, MONTH_NAMES } from "./mealPlanContext.js";

export const FOOD_SELECT = "id,food_name,category,kcal,protein_g,carbs_g,fat_g,fiber_g,iron_mg,zinc_mg,calcium_mg,vita_rae_mcg,vitc_mg,folate_mcg,vitb12_mcg,potassium_mg,sodium_mg,phosphorus_mg";

const DISCLAIMER = "A planning aid built from the Malawi Food Composition Table and published reference values. It is not a prescription: a dietitian or clinician must adjust it for any medical condition, allergy or medicine. Portions are estimates in grams.";
const round = (x, d = 0) => { const f = 10 ** d; return Math.round((x + Number.EPSILON) * f) / f; };
const num = (v) => { if (typeof v === "number") return Number.isFinite(v) ? v : null; if (typeof v === "string" && v.trim() !== "") { const n = Number(v); return Number.isFinite(n) ? n : null; } return null; };
const isObj = (x) => x && typeof x === "object" && !Array.isArray(x);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const bad = (error) => ({ ok: false, error });

export const NUTRIENTS = ["kcal", "protein_g", "carbs_g", "fat_g", "fiber_g", "iron_mg", "zinc_mg", "calcium_mg", "vita_rae_mcg", "vitc_mg", "folate_mcg", "vitb12_mcg", "potassium_mg", "sodium_mg", "phosphorus_mg"];
const MACROS = new Set(["kcal", "protein_g", "carbs_g", "fat_g"]);
const rowValue = (row, key) => (key === "kcal" ? num(row.kcal ?? row.energy_kcal) : num(row[key]));

// ── Roles ─────────────────────────────────────────────────────────────────────────────────────────

export const ROLES = ["nsima", "porridge", "root", "grain", "baked", "legume", "fish", "meat", "egg", "milk", "nut", "veg", "fruit", "oil"];

// kind: filler (scaled for energy or carbohydrate), protein (scaled for protein), fat (scaled for fat), fixed (follows energy gently), boost (groundnuts, only when energy is short)
const LIMITS = {
  nsima: [100, 700], porridge: [150, 500], root: [80, 450], grain: [80, 350], baked: [30, 200],
  legume: [40, 250], fish: [30, 150], meat: [30, 150], egg: [50, 150], milk: [100, 400], nut: [10, 80],
  veg: [50, 250], fruit: [60, 300], oil: [3, 30],
};
const GROUP_OF = { nsima: "Staples", porridge: "Staples", root: "Staples", grain: "Staples", baked: "Staples", legume: "Legumes", fish: "Protein", meat: "Protein", egg: "Protein", milk: "Dairy", nut: "Nuts and seeds", veg: "Vegetables", fruit: "Fruits", oil: "Fats and oils" };

// One household measure per role where the API already uses a Malawian measure (SERVING_SIZE_KEYWORDS in index.js).
const HOUSEHOLD = {
  nsima: { unit: "chipande", g: 175 }, porridge: { unit: "cup (chikombe)", g: 250 }, grain: { unit: "cup", g: 150 }, legume: { unit: "cup", g: 170 },
  egg: { unit: "egg", g: 50 }, milk: { unit: "cup", g: 250 }, nut: { unit: "tablespoon", g: 15 }, oil: { unit: "tablespoon", g: 15 }, root: { unit: "medium piece", g: 150 },
};

const READY = /\b(boiled|cooked|stewed|fried|roasted|steamed|baked|grilled|smoked|scrambled|omelette|bread|fritters?|scones?|cake|mandazi|doughnut|samosa|chapati|pancake|zitumbuwa|biscuit)\b/i;
const NOT_READY = /\b(raw|uncooked|powder|flour|meal|juice|jam|syrup|canned|concentrate|formula|infant|baby|breast)\b/i;
const FISH = /\b(fish|usipa|kapenta|chambo|mlamba|kampango|utaka|ncheni|tilapia|catfish|sardine|mbaba|bonya|matemba|mpasa)\b/i;
const LEGUME = /\b(beans?|cowpeas?|pigeon peas?|chickpeas?|lentils?|soya|soy|bambara|peas|nyemba|khobwe|nkhwanga)\b/i;
const ROOT = /\b(cassava|sweet potato|irish potato|potatoes?|yam|cocoyam|plantain|kondowole)\b/i;
const GRAIN = /\b(rice|maize|sorghum|millet|wheat|macaroni|spaghetti|pasta)\b/i;
const BAKED = /\b(bread|scones?|cake|fritters?|mandazi|doughnut|samosa|biscuit|chapati|pancake|zitumbuwa)\b/i;

/** The role a foods row plays in a meal, or null when it should not be used (raw, flour, baby food, drink, unknown). */
export function classifyFood(row) {
  const name = String(row?.food_name ?? "");
  const n = name.toLowerCase();
  const cat = String(row?.category ?? "").toLowerCase();
  if (!n || /baby|infant/.test(cat)) return null;
  const base = n.replace(/\bwith\b.*$/, ""); // "with groundnut flour" is an ingredient, not a reason to call the dish raw
  if (/\b(thick porridge|nsima)\b/.test(n)) return "nsima";
  if (/\b(porridge|phala)\b/.test(n)) return /\b(raw|powder|dry)\b/.test(n) ? null : "porridge";
  if (/fats/.test(cat) || /\b(cooking oil|margarine)\b/.test(n)) return /\b(oil|margarine)\b/.test(n) && !/\b(fish|cod liver)\b/.test(n) ? "oil" : null;
  if (/^fruit/.test(cat)) return /\b(dried|juice|jam|syrup|canned|powder|flour|concentrate)\b/.test(n) ? null : "fruit";
  if (/^\W*(groundnuts?|peanuts?|sesame|cashew|macadamia)\b/.test(n)) return /\b(roasted|boiled|cooked|paste|butter)\b/.test(n) ? "nut" : null;
  if (/\b(milk|yoghurt|yogurt|chambiko)\b/.test(n)) return /\b(powder|formula|breast|infant|condensed|evaporated|flour)\b/.test(n) ? null : "milk";
  if (/\begg\b/.test(n)) return /\b(boiled|fried|omelette|scrambled|cooked)\b/.test(n) ? "egg" : null;
  if (/^animal/.test(cat)) {
    if (!(READY.test(n) || /\b(dried|sun-dried)\b/.test(n)) || /\b(raw|uncooked|powder)\b/.test(n)) return null;
    if (FISH.test(n)) return "fish";
    return "meat";
  }
  if (/\b(leaves|leaf)\b/.test(n)) return (READY.test(n) || /\bdried\b/.test(n)) && !/\b(raw|uncooked)\b/.test(n) ? "veg" : null;
  if (/^legume/.test(cat) || LEGUME.test(n)) return READY.test(n) && !NOT_READY.test(base) ? "legume" : null;
  if (BAKED.test(n)) return /\b(raw|uncooked|powder|mix)\b/.test(n) ? null : "baked";
  if (ROOT.test(n)) return READY.test(n) && !NOT_READY.test(base) && /^(staples|vegetables)/.test(cat) ? "root" : null;
  if (/^vegetables/.test(cat)) return READY.test(n) && !NOT_READY.test(base) ? "veg" : null;
  if (GRAIN.test(n)) return READY.test(n) && !NOT_READY.test(base) ? "grain" : null;
  return null;
}

/** False when the stated energy does not match the food's own protein, carbohydrate and fat (a likely data entry error). */
export function energyConsistent(row) {
  const kcal = rowValue(row, "kcal"), p = num(row.protein_g), c = num(row.carbs_g), f = num(row.fat_g);
  if (kcal === null || p === null || f === null) return false;
  const carbs = c === null ? 0 : c;
  if (kcal < 30) return true;
  const atwater = 4 * p + 4 * carbs + 9 * f + 2 * (num(row.fiber_g) ?? 0); // fibre counts for 2 kcal/g in food tables
  return Math.abs(kcal - atwater) / kcal <= 0.35;
}

const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();

/** The usable foods by role. `excluded` counts what was dropped and why, so a thin result can be explained. */
export function buildPool(rows, opts = {}) {
  const diet = opts.diet || "omnivore";
  const avoid = (opts.avoid || []).map(norm).filter(Boolean);
  const skipIds = new Set((opts.exclude_ids || []).map(String));
  const rules = (opts.rules || []).map((r) => DIETARY_RULES[r]).filter(Boolean);
  const month = opts.seasonal ? opts.month || null : null;
  const pool = Object.fromEntries(ROLES.map((r) => [r, []]));
  const excluded = { not_ready_or_unknown: 0, energy_mismatch: 0, diet_or_avoid: 0, out_of_season: 0 };
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const role = classifyFood(row);
    if (!role) { excluded.not_ready_or_unknown++; continue; }
    if (!energyConsistent(row)) { excluded.energy_mismatch++; continue; }
    const name = norm(row.food_name);
    const dietOut = (diet !== "omnivore" && (role === "fish" || role === "meat")) || (diet === "vegan" && (role === "egg" || role === "milk"));
    const lower = String(row.food_name).toLowerCase();
    if (dietOut || rules.some((r) => r.re.test(lower)) || skipIds.has(String(row.id)) || avoid.some((a) => name.includes(a))) { excluded.diet_or_avoid++; continue; }
    const av = month ? availability(row.food_name, month) : null;
    if (av && av.status === "out_of_season") { excluded.out_of_season++; continue; }
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    pool[role].push({
      id: row.id,
      name: String(row.food_name).replace(/^\{+|\}+\*?$/g, "").trim(),
      role,
      leafy: /\b(leaves|leaf)\b/i.test(row.food_name),
      avail: av ? av.status : null,
      peak: !!av && av.status === "peak",
      per100: Object.fromEntries(NUTRIENTS.map((k) => [k, rowValue(row, k)])),
    });
  }
  pool.oil.sort((a, b) => Number(/\boil\b/i.test(b.name)) - Number(/\boil\b/i.test(a.name))); // cooking oil before margarine
  for (const r of ROLES.filter((x) => x !== "oil")) pool[r].sort((a, b) => (Number(b.peak) - Number(a.peak)) || (r === "veg" ? Number(b.leafy) - Number(a.leafy) : 0) || (Number(a.id) - Number(b.id)) || String(a.id).localeCompare(String(b.id)));
  let stapleFound = null;
  if (opts.staple && STAPLE_PATTERNS[opts.staple]) {
    const matching = pool.nsima.filter((f) => STAPLE_PATTERNS[opts.staple].test(f.name));
    stapleFound = matching.length > 0;
    if (matching.length) pool.nsima = matching;
  }
  return { pool, excluded, staple_found: stapleFound };
}

// ── Targets ───────────────────────────────────────────────────────────────────────────────────────

const DIETS = ["omnivore", "vegetarian", "vegan"];

/** Validates the request and resolves energy, protein, fat and carbohydrate targets. */
export function parseMealPlanRequest(body, opts = {}) {
  if (!isObj(body)) return bad("body must be a JSON object");
  const warnings = [], notes = [];

  const days = body.days === undefined ? 7 : num(body.days);
  if (days === null || !Number.isInteger(days) || days < 1 || days > 7) return bad("'days' must be a whole number from 1 to 7");
  const meals = body.meals_per_day === undefined ? 4 : num(body.meals_per_day);
  if (![3, 4, 5].includes(meals)) return bad("'meals_per_day' must be 3 (breakfast, lunch, dinner), 4 (adds an afternoon snack) or 5 (adds a morning snack too)");
  const diet = body.diet === undefined ? "omnivore" : String(body.diet).toLowerCase();
  if (!DIETS.includes(diet)) return bad(`'diet' must be one of: ${DIETS.join(", ")}`);

  let avoid = [];
  if (body.avoid !== undefined) {
    if (!Array.isArray(body.avoid) || body.avoid.length > 20 || body.avoid.some((a) => typeof a !== "string" || !a.trim() || a.length > 40)) return bad("'avoid' must be a list of up to 20 food words, each up to 40 characters, for example [\"fish\", \"groundnut\"]");
    avoid = body.avoid.map((a) => a.trim());
  }
  let excludeIds = [];
  if (body.exclude_ids !== undefined) {
    if (!Array.isArray(body.exclude_ids) || body.exclude_ids.length > 100) return bad("'exclude_ids' must be a list of up to 100 food ids");
    excludeIds = body.exclude_ids;
  }

  const ageYears = body.age_years !== undefined ? num(body.age_years) : body.age_months !== undefined && num(body.age_months) !== null ? num(body.age_months) / 12 : null;
  if (ageYears !== null && ageYears < 2) return bad("This planner is for people aged 2 years and over. For infants and young children use the paediatric endpoints (/paediatric/plan) and breastfeeding and complementary feeding guidance.");

  // Energy
  let energy = null, energySource;
  if (body.energy_kcal !== undefined) {
    energy = num(body.energy_kcal);
    if (energy === null || energy < 800 || energy > 6000) return bad("'energy_kcal' must be a number from 800 to 6000");
    energySource = "supplied by the caller";
  } else if (body.sex !== undefined || body.weight_kg !== undefined || body.age_years !== undefined) {
    const eng = computeEnergyRequirements(body);
    if (!eng.ok) return bad(`Could not work out an energy target (${eng.error}). Send energy_kcal, or sex, age_years, weight_kg, height_cm and pal_category.`);
    if (!eng.data.recommended) return bad("Could not work out an energy target from these details. Send energy_kcal, or add height_cm and pal_category.");
    energy = eng.data.recommended.kcal;
    energySource = `energy engine (${eng.data.recommended.id}): ${eng.data.recommended.reason}`;
    for (const w of eng.data.warnings || []) warnings.push(w);
  } else return bad("Send energy_kcal, or the person's sex, age_years, weight_kg, height_cm and pal_category so the energy target can be calculated");
  if (body.energy_adjust_kcal !== undefined) {
    const adj = num(body.energy_adjust_kcal);
    if (adj === null || adj < -1500 || adj > 1500) return bad("'energy_adjust_kcal' must be a number from -1500 to 1500 (for example -500 for gradual weight loss)");
    energy += adj;
    energySource += `; adjusted by ${adj > 0 ? "+" : ""}${adj} kcal`;
    if (energy < 800) return bad("After the adjustment the energy target is below 800 kcal/day, which this planner will not build. Check the numbers with a dietitian.");
  }
  energy = round(energy);

  // Protein
  const weight = body.weight_kg !== undefined ? num(body.weight_kg) : null;
  let protein, proteinSource;
  if (body.protein_g !== undefined) {
    protein = num(body.protein_g);
    if (protein === null || protein < 10 || protein > 400) return bad("'protein_g' must be a number from 10 to 400");
    proteinSource = "supplied (g/day)";
  } else if (body.protein_g_per_kg !== undefined) {
    const k = num(body.protein_g_per_kg);
    if (k === null || k < 0.3 || k > 3) return bad("'protein_g_per_kg' must be a number from 0.3 to 3");
    if (weight === null) return bad("'protein_g_per_kg' needs weight_kg");
    protein = k * weight; proteinSource = `${k} g/kg x ${weight} kg`;
  } else {
    const pct = body.protein_pct === undefined ? 15 : num(body.protein_pct);
    if (pct === null || pct < 8 || pct > 35) return bad("'protein_pct' must be a number from 8 to 35 (% of energy)");
    protein = (energy * pct) / 400; proteinSource = `${pct}% of energy`;
  }
  const proteinExact = protein; // carbohydrate and the energy check below use this, not the rounded figure
  protein = round(protein, 1);
  if (weight !== null && ageYears !== null && ageYears >= 18 && protein / weight < 0.8) warnings.push(`The protein target is ${round(protein / weight, 2)} g/kg, below the adult RDA of 0.8 g/kg.`);

  // Fat and carbohydrate
  const fatPct = body.fat_pct === undefined ? 25 : num(body.fat_pct);
  if (fatPct === null || fatPct < 15 || fatPct > 40) return bad("'fat_pct' must be a number from 15 to 40 (% of energy)");
  const fatExact = (energy * fatPct) / 900;
  const fat = round(fatExact, 1);
  // Carbohydrate is what is left after the exact protein and fat energy, so P x 4 + C x 4 + F x 9 matches the energy target.
  const carbExact = (energy - proteinExact * 4 - fatExact * 9) / 4;
  let carbs = round(carbExact, 1);
  let carbSource = `the rest of the energy (${energy > 0 ? round((carbExact * 400) / energy, 1) : 0}%)`;
  let carbMode = false;
  if (body.carb_g_per_day !== undefined) {
    const c = num(body.carb_g_per_day);
    if (c === null || c < 30 || c > 800) return bad("'carb_g_per_day' must be a number from 30 to 800");
    carbMode = true; carbs = round(c, 1); carbSource = "supplied (g/day)";
    const implied = protein * 4 + fat * 9 + carbs * 4;
    if (Math.abs(implied - energy) / energy > 0.1) notes.push(`With ${carbs} g of carbohydrate the day supplies about ${round(implied)} kcal against the ${energy} kcal target. Carbohydrate is the target that is followed; the energy shown is what results.`);
  }
  if (carbs < 0) return bad("The protein and fat targets leave no energy for carbohydrate. Lower protein_pct or fat_pct.");

  const limits = {};
  for (const [key, col] of [["max_sodium_mg", "sodium_mg"], ["max_potassium_mg", "potassium_mg"], ["max_phosphorus_mg", "phosphorus_mg"]]) {
    if (body[key] !== undefined) {
      const v = num(body[key]);
      if (v === null || v <= 0 || v > 20000) return bad(`'${key}' must be a positive number`);
      limits[col] = v;
    }
  }

  // Season and culture
  let startDate = null;
  if (body.start_date !== undefined) {
    if (typeof body.start_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.start_date) || Number.isNaN(Date.parse(`${body.start_date}T00:00:00Z`))) return bad("'start_date' must be a date like 2026-11-09");
    startDate = body.start_date;
  }
  let month = null;
  if (startDate) month = Number(startDate.slice(5, 7));
  else if (body.month !== undefined) { month = parseMonth(body.month); if (!month) return bad("'month' must be 1 to 12 or a month name such as November"); }
  else if (opts.now instanceof Date) month = new Date(opts.now.getTime() + 2 * 3600000).getUTCMonth() + 1; // Malawi time
  if (body.seasonal !== undefined && typeof body.seasonal !== "boolean") return bad("'seasonal' must be true or false");
  const seasonalRequested = body.seasonal !== false;
  let region = null;
  if (body.region !== undefined) { region = String(body.region).toLowerCase(); if (!REGIONS[region]) return bad(`'region' must be one of: ${Object.keys(REGIONS).join(", ")}`); }
  let staple = null, stapleSource = null;
  if (body.staple_preference !== undefined) {
    const sp = String(body.staple_preference).toLowerCase();
    if (!STAPLE_PREFERENCES.includes(sp)) return bad(`'staple_preference' must be one of: ${STAPLE_PREFERENCES.join(", ")}`);
    staple = sp === "mixed" ? null : sp; stapleSource = "supplied";
  } else if (region) { staple = REGIONS[region].staples[0]; stapleSource = `regional tendency (${region}); confirm with the person`; }
  let rules = [];
  if (body.dietary_rules !== undefined) {
    if (!Array.isArray(body.dietary_rules) || body.dietary_rules.some((r) => !DIETARY_RULES[String(r).toLowerCase()])) return bad(`'dietary_rules' must be a list from: ${Object.keys(DIETARY_RULES).join(", ")}`);
    rules = [...new Set(body.dietary_rules.map((r) => String(r).toLowerCase()))];
  }
  let meatlessDays = [];
  if (body.meatless_days !== undefined) {
    if (!Array.isArray(body.meatless_days) || body.meatless_days.some((d) => !WEEKDAYS.includes(String(d).toLowerCase()))) return bad(`'meatless_days' must be a list of weekday names such as ["wednesday","friday"]`);
    if (!startDate) return bad("'meatless_days' needs start_date so the days of the week are known");
    meatlessDays = [...new Set(body.meatless_days.map((d) => String(d).toLowerCase()))];
  }
  if (body.ramadan !== undefined && typeof body.ramadan !== "boolean") return bad("'ramadan' must be true or false");
  const ramadan = body.ramadan === true;
  if (ramadan && body.meals_per_day !== undefined) notes.push("meals_per_day is ignored in Ramadan mode: the day has suhoor, iftar, dinner and a late snack.");
  const language = body.language === undefined ? "en" : String(body.language).toLowerCase();
  if (!MEAL_LABELS[language]) return bad("'language' must be en or ny (Chichewa meal names)");
  const budget = body.budget === undefined ? "standard" : String(body.budget).toLowerCase();
  if (!["standard", "low"].includes(budget)) return bad("'budget' must be standard or low");
  const staplePattern = body.staple_pattern === undefined ? "nsima_twice" : String(body.staple_pattern).toLowerCase();
  if (!["nsima_twice", "varied"].includes(staplePattern)) return bad("'staple_pattern' must be nsima_twice (default) or varied");

  return { ok: true, data: { days, meals, diet, avoid, excludeIds, ageYears, context: { startDate, month, seasonal: seasonalRequested && month !== null, seasonalRequested, region, staple, stapleSource, rules, meatlessDays, ramadan, language, budget, staplePattern }, targets: { energy_kcal: energy, protein_g: protein, fat_g: fat, carbs_g: carbs, energy_source: energySource, protein_source: proteinSource, fat_source: `${fatPct}% of energy`, carbs_source: carbSource }, carbMode, limits, warnings, notes } };
}

// ── Day construction ──────────────────────────────────────────────────────────────────────────────

const SLOTS = {
  3: [["breakfast", 0.25], ["lunch", 0.4], ["dinner", 0.35]],
  4: [["breakfast", 0.25], ["lunch", 0.35], ["afternoon_snack", 0.1], ["dinner", 0.3]],
  5: [["breakfast", 0.2], ["morning_snack", 0.1], ["lunch", 0.3], ["afternoon_snack", 0.1], ["dinner", 0.3]],
};
const RAMADAN_SLOTS = [["suhoor", 0.3], ["iftar", 0.25], ["dinner", 0.35], ["late_snack", 0.1]];
const PROTEIN_CYCLE = ["legume", "fish", "legume", "meat", "egg", "fish", "legume", "meat"];
const proteinCycleFor = (ctx) => {
  const fishFirst = ctx.region && REGIONS[ctx.region]?.fish_first;
  if (ctx.budget === "low") return fishFirst ? ["fish", "legume", "fish", "legume", "egg", "fish", "legume"] : ["legume", "fish", "legume", "egg", "legume", "fish", "legume"];
  return fishFirst ? ["fish", "legume", "fish", "egg", "legume", "fish", "meat"] : PROTEIN_CYCLE;
};
const DINNER_STAPLE = ["nsima", "nsima", "grain", "root", "nsima", "grain", "nsima"];
const STAPLE_FALLBACK = ["nsima", "porridge", "root", "grain", "baked"];

const BREAKFAST = [
  [["porridge", "F", 0.6], [["egg", "milk", "nut", "legume"], "P", 0.25], ["fruit", "X", 0.15]],
  [["root", "F", 0.55], [["egg", "milk", "nut", "legume"], "P", 0.25], ["fruit", "X", 0.2]],
  [["porridge", "F", 0.6], [["nut", "milk", "egg", "legume"], "P", 0.25], ["fruit", "X", 0.15]],
  [["baked", "F", 0.5], [["milk", "egg", "nut", "legume"], "P", 0.3], ["fruit", "X", 0.2]],
];
const SNACK = [
  [["fruit", "X", 0.7], [["nut", "milk", "legume"], "P", 0.3]],
  [["baked", "F", 0.6], [["milk", "nut", "egg"], "P", 0.4]],
  [["root", "F", 0.6], ["fruit", "X", 0.4]],
  [[["milk", "nut", "egg"], "P", 0.5], ["fruit", "X", 0.5]],
  [["fruit", "X", 1]],
];

const kindOf = (k) => (k === "F" ? "filler" : k === "P" ? "protein" : "fixed");
const chainFor = (r, k) => (Array.isArray(r) ? r : k === "F" ? [r, ...STAPLE_FALLBACK] : [r]);

function firstRole(pool, chain, start = 0, skip = null) {
  const list = Array.isArray(chain) ? chain : [chain];
  for (let i = 0; i < list.length; i++) { const r = list[(start + i) % list.length]; if (pool[r]?.length && !(skip && skip.has(r))) return r; }
  if (skip) for (let i = 0; i < list.length; i++) { const r = list[(start + i) % list.length]; if (pool[r]?.length) return r; }
  return null;
}

function pickFood(pool, role, rot, used) {
  const list = pool[role] || [];
  if (!list.length) return null;
  for (let k = 0; k < list.length; k++) { const f = list[(rot + k) % list.length]; if (!used.has(f.id)) return f; }
  return list[rot % list.length];
}

function newItem(slot, slotKcal, food, share, kind, role) {
  const [min, max] = LIMITS[role];
  const per = Math.max(food.per100.kcal ?? 0, 5);
  const start = kind === "boost" ? 0 : clamp(((slotKcal * share) / per) * 100, min, max);
  return { slot, role, kind, food, g: start, min: kind === "boost" ? 0 : min, max: role === "oil" ? LIMITS.oil[1] : max };
}

/** The foods for one day, before portion sizing. */
function composeDay(pool, d, slots, energy, ctx = {}) {
  const cycle = ctx.cycle || PROTEIN_CYCLE;
  const dinnerStaple = ctx.dinnerStaple || DINNER_STAPLE;
  const used = new Set();
  const usedRoles = new Set();
  const items = [];
  const gaps = [];
  const add = (slot, slotKcal, chainOrRole, kind, share, rot, start = 0) => {
    // One egg dish a day: a second 50 g egg alone can overshoot a small protein target.
    const role = firstRole(pool, chainOrRole, start, kind === "protein" && usedRoles.has("egg") ? new Set(["egg"]) : null);
    if (!role) { gaps.push(Array.isArray(chainOrRole) ? chainOrRole[0] : chainOrRole); return null; }
    const food = pickFood(pool, role, rot, used);
    used.add(food.id);
    usedRoles.add(role);
    const it = newItem(slot, slotKcal, food, share, kind, role);
    items.push(it);
    return it;
  };
  let firstMainProtein = null;
  for (const [slot, share] of slots) {
    const kcal = energy * share;
    if (slot === "breakfast" || slot === "iftar") {
      for (const [r, k, s] of BREAKFAST[(d + (slot === "iftar" ? 2 : 0)) % BREAKFAST.length]) add(slot, kcal, chainFor(r, k), kindOf(k), s, d, Array.isArray(r) ? d : 0);
      add(slot, kcal, "nut", "boost", 0, d);
    } else if (slot === "lunch" || slot === "dinner" || slot === "suhoor") {
      const laterMeal = slot === "dinner";
      const staple = laterMeal ? dinnerStaple[d % dinnerStaple.length] : "nsima";
      add(slot, kcal, [staple, ...STAPLE_FALLBACK], "filler", 0.52, d + (laterMeal ? 1 : 0));
      let proteinRole = firstRole(pool, cycle, (d + (laterMeal ? 3 : slot === "suhoor" ? 5 : 0)) % cycle.length);
      if (laterMeal && proteinRole === firstMainProtein) {
        const other = cycle.filter((r) => r !== firstMainProtein && pool[r]?.length);
        if (other.length) proteinRole = other[(d + 1) % other.length];
      }
      const p = add(slot, kcal, [proteinRole || "legume", "fish", "legume", "meat", "egg", "milk", "nut"], "protein", 0.26, d + (laterMeal ? 2 : 0));
      if (!laterMeal && p && !firstMainProtein) firstMainProtein = p.role;
      add(slot, kcal, "veg", "fixed", 0.15, d + (laterMeal ? 3 : 0));
      add(slot, kcal, "oil", "fat", 0.07, 0);
    } else {
      for (const [r, k, s] of SNACK[(d + (slot === "afternoon_snack" ? 1 : 3)) % SNACK.length]) add(slot, kcal, chainFor(r, k), kindOf(k), s, d + 2, Array.isArray(r) ? d : 0);
      add(slot, kcal, "nut", "boost", 0, d + 1);
    }
  }
  return { items, gaps };
}

// ── Portion sizing ────────────────────────────────────────────────────────────────────────────────

const amount = (it, key) => ((it.food.per100[key] ?? 0) * it.g) / 100;
const sumOf = (items, key, pred = () => true) => items.reduce((a, it) => a + (pred(it) ? amount(it, key) : 0), 0);
const scale = (items, f) => { for (const it of items) it.g = clamp(it.g * f, it.min, it.max); };

/** Adjusts the grams of each item until the day meets its targets (or runs into portion limits). */
function solveDay(items, t, carbMode) {
  const of = (kind) => items.filter((i) => i.kind === kind);
  const fillers = of("filler"), proteins = of("protein"), fats = of("fat"), fixed = of("fixed"), boosts = of("boost");
  const driver = carbMode ? "carbs_g" : "kcal";
  const goal = carbMode ? t.carbs_g : t.energy_kcal;
  for (let iter = 0; iter < 80; iter++) {
    const before = items.map((i) => i.g);
    const protein = sumOf(items, "protein_g");
    if (proteins.length && protein > 0) scale(proteins, clamp(Math.pow(t.protein_g / protein, 0.8), 0.85, 1.2));
    const fat = sumOf(items, "fat_g");
    if (fats.length && fat > 0) scale(fats, clamp(Math.pow(t.fat_g / fat, 0.8), 0.8, 1.25));
    let cur = sumOf(items, driver);
    if (cur > 0 && goal > cur) {
      scale(fillers, clamp(goal / cur, 1, 1.18));
      scale(fixed, clamp(Math.pow(goal / cur, 0.4), 1, 1.08));
      cur = sumOf(items, driver);
      const deficit = goal - cur;
      if (!carbMode && deficit > goal * 0.01 && boosts.length) {
        const perBoost = deficit / boosts.length;
        for (const b of boosts) { const kcal100 = Math.max(b.food.per100.kcal ?? 0, 1); b.g = clamp(b.g + (perBoost / kcal100) * 100 * 0.6, 0, b.max); }
      }
    } else if (cur > goal) {
      const surplus = cur - goal;
      const boostEnergy = carbMode ? 0 : sumOf(boosts, "kcal");
      if (boostEnergy > 0) {
        const cut = Math.min(1, surplus / boostEnergy);
        for (const b of boosts) b.g = clamp(b.g * (1 - cut), 0, b.max);
      }
      cur = sumOf(items, driver);
      if (cur > goal) {
        scale(fillers, clamp(goal / cur, 0.82, 1));
        scale(fixed, clamp(Math.pow(goal / cur, 0.4), 0.92, 1));
      }
    }
    const moved = items.reduce((a, i, k) => a + Math.abs(i.g - before[k]), 0);
    if (moved < 0.05 * items.length) break;
  }
}

function finaliseGrams(items) {
  for (const it of items) {
    if (it.role === "oil") it.g = Math.round(it.g);
    else if (it.role === "egg") it.g = Math.max(50, Math.round(it.g / 50) * 50);
    else it.g = Math.round(it.g / 5) * 5;
  }
  return items.filter((it) => it.g >= (it.kind === "boost" ? 10 : 1));
}

// A household amount is shown only as a rounded multiple of one measure, so it is checked against the grams it stands for.
// Halves are tried first, then quarters, thirds and tenths, and a tablespoon of oil or groundnuts drops to teaspoons
// (a third of a tablespoon, as in /measures) for small amounts. The first that lands within the tolerance is used.
export const HOUSEHOLD_TOLERANCE_PERCENT = 10;
const HOUSEHOLD_STEPS = [0.5, 0.25, 1 / 3, 0.1];
export function householdMeasure(role, grams) {
  const h = HOUSEHOLD[role];
  if (!h || !(grams > 0)) return null;
  const options = h.unit === "tablespoon"
    ? [[h.unit, h.g, 0.5], [h.unit, h.g, 0.25], ["teaspoon", h.g / 3, 1], ["teaspoon", h.g / 3, 0.5], [h.unit, h.g, 1 / 3], ["teaspoon", h.g / 3, 0.25], ["teaspoon", h.g / 3, 0.1]]
    : HOUSEHOLD_STEPS.map((step) => [h.unit, h.g, step]);
  let best = null;
  for (const [unit, unitG, step] of options) {
    const quantity = Math.max(Math.round(grams / unitG / step) * step, step);
    const error = ((quantity * unitG - grams) / grams) * 100;
    const candidate = { quantity, unit, unit_g: unitG, approx_g: round(quantity * unitG, 1), error_percent: round(error, 1) };
    if (Math.abs(error) <= HOUSEHOLD_TOLERANCE_PERCENT) return candidate;
    if (!best || Math.abs(error) < Math.abs(best.error_percent)) best = candidate;
  }
  return best;
}
const quantityText = (q) => {
  const whole = Math.floor(q + 1e-9), thirds = Math.round((q - whole) * 3);
  if (Math.abs((q - whole) * 3 - thirds) < 1e-6 && (thirds === 1 || thirds === 2)) return `${whole ? `${whole} ` : ""}${thirds}/3`;
  return String(round(q, 2));
};
const household = (it) => {
  const m = householdMeasure(it.role, it.g);
  return m ? `about ${quantityText(m.quantity)} x ${m.unit} (${round(m.unit_g, 1)} g)` : null;
};

// Tolerances (% of target) used for the day warnings and for target_check.
const TARGET_TOLERANCE = { energy_kcal: 7, protein_g: 10, carbs_g: 10, fat_g: 20 };

const PROTEIN_ROLES = ["legume", "fish", "meat", "egg", "milk", "nut"];
const CARB_ROLES = ["root", "fruit", "baked", "nsima", "grain", "porridge"];
const FAT_ROLES = ["oil", "nut", "egg", "milk", "fish", "meat", "legume"];
const KEY_ROLES = { protein_g: PROTEIN_ROLES, carbs_g: CARB_ROLES, fat_g: FAT_ROLES };
const KEY_NAME = { protein_g: "protein", carbs_g: "carbohydrate", fat_g: "fat" };
const MACRO_KEYS = ["protein_g", "carbs_g", "fat_g"];
// The most worth suggesting as an extra portion (grams): well under the day's own portion limit, so a suggestion stays practical.
const EXTRA_PORTION_MAX = { nsima: 350, porridge: 300, root: 225, grain: 175, baked: 100, legume: 125, fish: 90, meat: 90, egg: 100, milk: 250, nut: 40, fruit: 150, oil: 20 };
// Rough relative cost of a role in Malawi (1 cheapest). With budget "low" the plan already leaves meat out of the relish rotation, so it is not suggested either.
const COST_TIER = { nsima: 1, porridge: 1, root: 1, legume: 1, veg: 1, fruit: 1, grain: 2, fish: 2, nut: 2, egg: 2, oil: 2, milk: 3, baked: 3, meat: 4 };
// Which roles fit which meal, so a swap or addition lands where it would normally be eaten.
const LIGHT_SLOT = ["fruit", "baked", "root", "milk", "nut", "egg", "legume"];
const MAIN_SLOT = ["nsima", "grain", "root", "legume", "fish", "meat", "egg", "nut", "milk", "oil"];
const SLOT_ROLES = { breakfast: ["porridge", "root", "baked", "egg", "milk", "nut", "legume", "fruit"], morning_snack: LIGHT_SLOT, afternoon_snack: LIGHT_SLOT, late_snack: LIGHT_SLOT, lunch: MAIN_SLOT, dinner: MAIN_SLOT, suhoor: MAIN_SLOT, iftar: [...MAIN_SLOT, "porridge", "fruit", "baked"] };
const devPct = (v, t) => (t ? ((v - t) / t) * 100 : 0);
const signed = (n) => `${n > 0 ? "+" : ""}${n}`;

/**
 * Energy-aware adjustments that would close a protein, carbohydrate or fat shortfall. Two kinds, each labelled:
 *   "replacement": take some (or all) of one food in the day out and put a different food in its place, in the same meal;
 *   "addition": add a portion of a food to the day.
 * Candidate foods come only from the day's pool, so the diet, avoid list, excluded ids, dietary rules, season and meat-free days are already
 * respected, and with budget "low" meat is left out too. Every option is projected onto the whole day and kept only if
 *   - it closes at least half of the shortfall without overshooting the target's tolerance,
 *   - the day's energy stays within the energy tolerance of its reference (or, if it was already outside, moves closer), and
 *   - no other macronutrient that was within tolerance is pushed outside it.
 * Ranking: fully corrects the shortfall, then closest to the energy reference, then in-season, region (fish first on the lake), cost, closeness to target.
 * When nothing qualifies, `reason` says why, from the checks that failed.
 */
function suggestAdjustments({ pool, items, slots, key, targets, energyRef, budget, region, filters = [], max = { replacement: 2, addition: 2 } }) {
  const name = KEY_NAME[key];
  const roles = KEY_ROLES[key].filter((r) => !(budget === "low" && COST_TIER[r] >= 4));
  const poolCount = roles.reduce((a, r) => a + (pool[r]?.length || 0), 0);
  const base = { kcal: sumOf(items, "kcal"), protein_g: sumOf(items, "protein_g"), carbs_g: sumOf(items, "carbs_g"), fat_g: sumOf(items, "fat_g") };
  const goal = targets[key];
  const gap = goal - base[key];
  const tolE = TARGET_TOLERANCE.energy_kcal;
  const lo = energyRef * (1 - tolE / 100), hi = energyRef * (1 + tolE / 100);
  const inDay = new Set(items.map((i) => i.food.id));
  const fishFirst = Boolean(region && REGIONS[region]?.fish_first);
  const tally = { candidates: 0, pairs: 0, closes_gap: 0, overshoot: 0, energy_high: 0, energy_low: 0, macro: { protein_g: 0, carbs_g: 0, fat_g: 0 } };

  const project = (f, g, o, r) => {
    const v = (food, k, grams) => ((food.per100[k] ?? 0) * grams) / 100;
    const out = {};
    for (const k of ["kcal", ...MACRO_KEYS]) out[k] = base[k] + v(f, k, g) - (o ? v(o.food, k, r) : 0);
    return out;
  };
  // null when the option passes every check, otherwise the first check it fails
  const test = (proj, minShare) => {
    if (proj[key] - base[key] < gap * minShare - 1e-9) return "gap";
    tally.closes_gap++;
    if (devPct(proj[key], goal) > TARGET_TOLERANCE[key]) { tally.overshoot++; return "overshoot"; }
    const inBand = proj.kcal >= lo && proj.kcal <= hi;
    if (!inBand && !(Math.abs(proj.kcal - energyRef) < Math.abs(base.kcal - energyRef))) { tally[proj.kcal > hi ? "energy_high" : "energy_low"]++; return "energy"; }
    for (const m of MACRO_KEYS) {
      if (m === key) continue;
      const before = Math.abs(devPct(base[m], targets[m])), after = Math.abs(devPct(proj[m], targets[m]));
      if (after > TARGET_TOLERANCE[m] && after > before + 1e-9) { tally.macro[m]++; return "macro"; }
    }
    return null;
  };

  const found = [];
  const grid = (role, lowG) => { const step = role === "egg" ? 50 : role === "oil" ? 1 : 5; const out = []; for (let g = Math.ceil(lowG / step) * step; g <= (EXTRA_PORTION_MAX[role] ?? LIMITS[role][1]); g += step) out.push(g); return out; };
  // An addition must close at least half of the gap. A swap is limited by how much of the original food can come out, so a swap
  // that closes at least 30% is kept and marked as a partial correction (corrects_shortfall false) rather than dropped.
  const bestPortion = (f, role, o, r) => {
    let best = null;
    for (const g of grid(role, LIMITS[role][0])) {
      const proj = project(f, g, o, r);
      if (test(proj, o ? 0.3 : 0.5)) continue;
      const d = Math.abs(devPct(proj[key], goal));
      if (!best || d < best.d - 1e-9) best = { g, d, proj };
    }
    return best;
  };

  if (gap > 0) {
    // Additions
    for (const role of roles) for (const f of pool[role] || []) {
      if (!(f.per100[key] > 0) || !(f.per100.kcal > 0)) continue;
      tally.candidates++;
      const best = bestPortion(f, role, null, 0);
      if (best) found.push({ type: "addition", f, role, o: null, r: 0, ...best });
    }
    // Replacements: some or all of one food in the day for a different, fresh food of a role that fits the same meal
    for (const o of items) {
      if (o.role === "veg" || o.role === "oil") continue;
      const fits = SLOT_ROLES[o.slot] || MAIN_SLOT;
      const canRemoveAll = o.kind !== "filler" || items.some((x) => x !== o && x.slot === o.slot && x.kind === "filler");
      const rounded = (x) => (o.role === "egg" ? o.g : Math.round(x / 5) * 5);
      const rs = [...new Set([o.g, rounded(o.g * 0.5), rounded(o.g / 3)])].filter((r) => r >= (o.role === "egg" ? 50 : 5) && r <= o.g && (r === o.g ? canRemoveAll : o.g - r >= LIMITS[o.role][0]));
      if (!rs.length) continue;
      for (const role of roles) {
        if (!fits.includes(role) || (o.kind === "protein" && !PROTEIN_ROLES.includes(role))) continue;
        for (const f of pool[role] || []) {
          if (f.id === o.food.id || inDay.has(f.id) || !(f.per100[key] > 0) || !(f.per100.kcal > 0)) continue;
          tally.pairs++;
          for (const r of rs) {
            const best = bestPortion(f, role, o, r);
            if (best) found.push({ type: "replacement", f, role, o, r, ...best });
          }
        }
      }
    }
  }

  const rank = (c) => {
    const proj = c.proj;
    const corrected = devPct(proj[key], goal) >= -TARGET_TOLERANCE[key];
    return [corrected ? 0 : 1, budget === "low" ? COST_TIER[c.role] : 0, Math.round(Math.abs(proj.kcal - energyRef) / energyRef * 100), c.f.peak ? 0 : 1, fishFirst && key === "protein_g" && c.role === "fish" ? 0 : 1, COST_TIER[c.role], Math.round(c.d), c.type === "replacement" ? 0 : 1, c.f.id];
  };
  const cmp = (a, b) => { const x = rank(a), y = rank(b); for (let i = 0; i < x.length; i++) { if (x[i] !== y[i]) return typeof x[i] === "number" ? x[i] - y[i] : String(x[i]).localeCompare(String(y[i])); } return 0; };
  const pick = (list, n) => {
    const out = [], foods = new Set(), origs = new Set(), rolesSeen = new Set();
    const sorted = [...list].sort(cmp);
    for (const pass of [0, 1]) for (const c of sorted) {
      if (out.length >= n || out.includes(c) || foods.has(c.f.id) || (c.o && origs.has(c.o)) || (pass === 0 && rolesSeen.has(c.role))) continue;
      out.push(c); foods.add(c.f.id); rolesSeen.add(c.role); if (c.o) origs.add(c.o);
    }
    return out;
  };
  const chosen = [...pick(found.filter((c) => c.type === "replacement"), max.replacement), ...pick(found.filter((c) => c.type === "addition"), max.addition)];

  const slotFor = (role) => {
    const ok = slots.map(([slot, share]) => ({ slot, load: sumOf(items.filter((i) => i.slot === slot), "kcal") / Math.max(targets.energy_kcal * share, 1) })).filter((x) => (SLOT_ROLES[x.slot] || MAIN_SLOT).includes(role));
    return ok.length ? ok.sort((a, b) => a.load - b.load)[0].slot : null;
  };
  const suggestions = chosen.map((c) => {
    const proj = {};
    for (const k of NUTRIENTS) proj[k] = round(sumOf(items, k) + ((c.f.per100[k] ?? 0) * c.g) / 100 - (c.o ? ((c.o.food.per100[k] ?? 0) * c.r) / 100 : 0), k === "kcal" ? 0 : 1);
    const gross = { [key]: round(((c.f.per100[key] ?? 0) * c.g) / 100, 1), kcal: round(((c.f.per100.kcal ?? 0) * c.g) / 100) };
    const removed = c.o ? { [key]: round(((c.o.food.per100[key] ?? 0) * c.r) / 100, 1), kcal: round(((c.o.food.per100.kcal ?? 0) * c.r) / 100) } : null;
    const net = { [key]: round(gross[key] - (removed ? removed[key] : 0), 1), kcal: round(gross.kcal - (removed ? removed.kcal : 0)) };
    const hh = household({ role: c.role, g: c.g });
    const meal = c.o ? c.o.slot : slotFor(c.role);
    const hhOrig = c.o ? household({ role: c.o.role, g: c.r }) : null;
    const eDev = round(devPct(proj.kcal, targets.energy_kcal), 1);
    const missing = NUTRIENTS.filter((k) => c.f.per100[k] === null);
    const corrected = devPct(proj[key], goal) >= -TARGET_TOLERANCE[key];
    return {
      for: key, type: c.type,
      food_id: c.f.id, food: c.f.name, role: c.role, grams: c.g, ...(hh ? { household: hh } : {}),
      suggested: { food_id: c.f.id, food: c.f.name, role: c.role, grams: c.g, ...(hh ? { household: hh } : {}), ...(meal ? { meal } : {}), ...(c.f.avail === "peak" ? { availability: "peak season" } : c.f.avail === "in_season" ? { availability: "in season" } : {}) },
      original: c.o ? { food_id: c.o.food.id, food: c.o.food.name, role: c.o.role, meal: c.o.slot, grams_in_plan: c.o.g, replace_grams: c.r, remaining_grams: c.o.g - c.r, ...(hhOrig ? { household: hhOrig } : {}), removes: removed } : null,
      adds: gross,
      net_change: net,
      projected_day_totals: proj,
      projected_macro_percent_of_energy: macroPercentOfEnergy(proj),
      projected_versus_target: { energy_kcal: eDev, protein_g: pctOf(proj.protein_g, targets.protein_g), carbs_g: pctOf(proj.carbs_g, targets.carbs_g), fat_g: pctOf(proj.fat_g, targets.fat_g) },
      energy_check: { reference_kcal: round(energyRef), tolerance_percent: tolE, projected_kcal: proj.kcal, within_tolerance: proj.kcal >= lo && proj.kcal <= hi },
      corrects_shortfall: corrected,
      closes_percent_of_gap: gap > 0 ? round(Math.min(100, (net[key] / gap) * 100)) : null,
      reason: c.type === "replacement"
        ? `Swap ${c.r} g of ${c.o.food.name} (${c.o.slot.replace(/_/g, " ")}) for ${c.g} g of ${c.f.name}: ${signed(net[key])} g ${name} and ${signed(net.kcal)} kcal, so the day is ${proj.kcal} kcal (${signed(eDev)}% of the energy target) with ${proj[key]} g ${name}${corrected ? ", back within tolerance" : `, closing ${gap > 0 ? round(Math.min(100, (net[key] / gap) * 100)) : 0}% of the gap`}.`
        : `Add ${c.g} g of ${c.f.name}${meal ? ` (${meal.replace(/_/g, " ")})` : ""}: ${signed(net[key])} g ${name} and ${signed(net.kcal)} kcal, so the day is ${proj.kcal} kcal (${signed(eDev)}% of the energy target) with ${proj[key]} g ${name}${corrected ? ", back within tolerance" : `, closing ${gap > 0 ? round(Math.min(100, (net[key] / gap) * 100)) : 0}% of the gap`}.`,
      ...(missing.length ? { incomplete_nutrients: missing, note: "The food table has no value for these nutrients in the suggested food, so the projected totals for them are minimums." } : {}),
    };
  });

  let reason = null, blocked = [];
  if (!suggestions.length) {
    const energyWord = `${round(lo)} to ${round(hi)} kcal (${tolE}% of ${round(energyRef)} kcal)`;
    if (poolCount === 0) {
      blocked.push("no_foods_available");
      reason = `No ${name} foods are left for this day after the plan's filters${filters.length ? ` (${filters.join("; ")})` : ""}.`;
    } else if (tally.closes_gap === 0) {
      blocked.push("portion_limits");
      reason = `Even the largest practical portions do not close enough of the ${round(gap, 1)} g ${name} gap, as an addition (at least half) or a swap (at least 30%): the largest extra portions suggested are ${roles.filter((r) => pool[r]?.length).map((r) => `${EXTRA_PORTION_MAX[r] ?? LIMITS[r][1]} g of ${r}`).join(", ")}.`;
    } else {
      const why = [];
      if (tally.energy_high) { blocked.push("energy_above_tolerance"); why.push(`take the day's energy above ${round(hi)} kcal, outside the ${energyWord} range`); }
      if (tally.energy_low) { blocked.push("energy_below_tolerance"); why.push(`leave energy below ${round(lo)} kcal, outside the ${energyWord} range`); }
      for (const m of MACRO_KEYS) if (tally.macro[m]) { blocked.push(`${KEY_NAME[m]}_out_of_tolerance`); why.push(`push ${KEY_NAME[m]} outside its ${TARGET_TOLERANCE[m]}% tolerance`); }
      if (tally.overshoot) { blocked.push("overshoots_target"); why.push(`overshoot the ${name} target`); }
      reason = `Portions large enough to close the ${round(gap, 1)} g ${name} gap exist, but they ${why.join(", and ")}. ${tally.pairs ? "Swaps were checked as well as additions." : "No food in this day could be swapped out without leaving a meal without its staple or relish."}`;
    }
    if (budget === "low" && KEY_ROLES[key].some((r) => COST_TIER[r] >= 4)) reason += " Meat was not offered because budget is low.";
  }
  return { suggestions, reason, blocked_by: blocked };
}

/** The sentence fragment that goes after a below-target warning: swaps first (they hold energy), then additions, or why neither exists. */
function shortfallText(key, gap, adj, atEnergyTarget) {
  const name = KEY_NAME[key];
  const reps = adj.suggestions.filter((s) => s.type === "replacement");
  const adds = adj.suggestions.filter((s) => s.type === "addition");
  const day = (s) => `day would be ${s.projected_day_totals.kcal} kcal and ${s.projected_day_totals[key]} g ${name}`;
  const parts = [];
  if (reps.length) parts.push(` Energy-aware replacements (gap ${gap} g): ${reps.map((s) => `swap ${s.original.replace_grams} g of ${s.original.food} for about ${s.grams} g of ${s.food} (net ${signed(s.net_change[key])} g ${name}, ${signed(s.net_change.kcal)} kcal; ${day(s)})`).join("; or ")}.`);
  if (adds.length) parts.push(` Practical additions from the foods available for this plan (gap ${gap} g): ${adds.map((s) => `about ${s.grams} g of ${s.food} (+${s.adds[key]} g ${name}, +${s.adds.kcal} kcal; ${day(s)})`).join("; or ")}.`);
  else if (reps.length) parts.push(` Practical additions from the foods available for this plan (gap ${gap} g): none that keep energy within ${TARGET_TOLERANCE.energy_kcal}% of the target.`);
  if (atEnergyTarget && adds.length) parts.push(" The day already meets its energy target, so these additions would take energy above it (within the tolerance); the replacements keep energy level.");
  else if (atEnergyTarget && reps.length) parts.push(" The day already meets its energy target, so any addition would take energy above it beyond the tolerance: only replacements are offered.");
  if (!adj.suggestions.length) parts.push(` No single available food could cover at least half of this gap within normal portion sizes and the energy tolerance. ${adj.reason}`);
  return parts.join("");
}

const totals = (items) => {
  const out = {};
  for (const k of NUTRIENTS) out[k] = round(sumOf(items, k), k === "kcal" ? 0 : 1);
  return out;
};

// Share of energy from each macronutrient (Atwater 4/4/9). All three use the same denominator, the sum of
// the macronutrient energy, so the percentages add up to about 100 whatever the food table's own kcal says.
export const macroPercentOfEnergy = ({ protein_g = 0, carbs_g = 0, fat_g = 0 }) => {
  const protein = protein_g * 4, carbohydrate = carbs_g * 4, fat = fat_g * 9;
  const total = protein + carbohydrate + fat;
  if (!(total > 0)) return { protein: 0, carbohydrate: 0, fat: 0 };
  return { protein: round((protein / total) * 100, 1), carbohydrate: round((carbohydrate / total) * 100, 1), fat: round((fat / total) * 100, 1) };
};

const pctOf = (cur, target) => (target ? round(((cur - target) / target) * 100, 1) : null);

// ── Generate ──────────────────────────────────────────────────────────────────────────────────────

const SEASON_SOURCES = ["FEWS NET Malawi seasonal calendar and outlooks", "Starfish Malawi, Everyday food in Malawi", "IITA Bulletin 2012 (rainy-season vegetables)", "The Nation Malawi (mango season)", "CorpsAfrica Malawi (insects)"];

function seasonBlock(ctx, pools, poolFor, monthOfDay, days) {
  if (!ctx.month) return { applied: false, reason: "No month was given and none could be worked out. Send month (1 to 12 or a name) or start_date to use the seasonal calendar." };
  const months = [...new Set(Array.from({ length: days }, (_, d) => monthOfDay(d)))];
  const lean = months.some((m) => [11, 12, 1, 2, 3].includes(m));
  return {
    applied: ctx.seasonal,
    months: months.map((m) => {
      const b = ctx.seasonal ? poolFor(m) : null;
      return { ...seasonOfMonth(m), ...(b ? { foods_left_out_as_out_of_season: b.excluded.out_of_season, foods_in_peak_season: Object.values(b.pool).flat().filter((f) => f.peak).length } : {}) };
    }),
    ...(ctx.seasonal ? {} : { note: "seasonal is false, so the calendar was not used to choose foods." }),
    advice: lean ? "This is within the usual lean season: household stores of maize and protein foods are often low and prices high. If meat and eggs are out of reach, set budget to low (beans, groundnuts, small dried fish, leafy vegetables) and favour what the household grows or finds." : "Stocks are usually better at this time of year, so a wider range of staples and relishes should be available.",
    how_it_works: "A few foods with a clearly short season (such as mango, masuku, rainy-season amaranth and green maize) are left out of season unless dried. Others are listed first in the months they are at their peak. Foods with no seasonal rule are treated as available all year.",
    limits: "This calendar is compiled from published sources, not measured data. Availability varies by district, altitude, irrigation and year. Confirm with the household and local markets.",
    sources: SEASON_SOURCES,
  };
}

function cultureBlock(ctx, stapleFound) {
  const notes = [...CULTURE_NOTES];
  if (ctx.region) notes.push(REGIONS[ctx.region].note);
  for (const r of ctx.rules) notes.push(DIETARY_RULES[r].note);
  if (ctx.meatlessDays.length) notes.push(`Meat is left out on ${ctx.meatlessDays.join(" and ")}. Fish, eggs and milk are still used; add them to 'avoid' if they are also set aside.`);
  if (ctx.ramadan) notes.push("Ramadan pattern: suhoor before dawn, iftar at sunset, dinner, and a late snack. Fluids are not planned here. People with diabetes, pregnant or breastfeeding women, children, and anyone taking regular medicines should ask their clinician about fasting.");
  if (ctx.budget === "low") notes.push("Low budget: meat is left out of the relish rotation in favour of beans, small fish, eggs, groundnuts and leafy vegetables.");
  if (ctx.language === "ny") notes.push("Meal names are in Chichewa and local food names come from the foods table. Have a Chichewa speaker check the labels before they reach patients.");
  return {
    region: ctx.region,
    staple_preference: ctx.staple || "mixed",
    staple_preference_source: ctx.stapleSource,
    staple_found_in_foods_table: stapleFound,
    staple_pattern: ctx.staplePattern,
    dietary_rules: ctx.rules,
    meatless_days: ctx.meatlessDays,
    ramadan: ctx.ramadan,
    language: ctx.language,
    budget: ctx.budget,
    notes,
    ask_the_person: ASK_THE_PERSON,
  };
}

/** Builds the plan. Returns { ok, data } or { ok: false, error }. */
export function generateMealPlan(body, foodRows, opts = {}) {
  const req = parseMealPlanRequest(body, opts);
  if (!req.ok) return req;
  const { days, meals, diet, avoid, excludeIds, targets, carbMode, limits, warnings, notes, context: ctx } = req.data;

  // One pool per month: a plan that starts late in a month can cross into the next season.
  const monthOfDay = (d) => (!ctx.month ? null : !ctx.startDate ? ctx.month : new Date(Date.parse(`${ctx.startDate}T00:00:00Z`) + d * 86400000).getUTCMonth() + 1);
  const dateOfDay = (d) => (ctx.startDate ? new Date(Date.parse(`${ctx.startDate}T00:00:00Z`) + d * 86400000).toISOString().slice(0, 10) : null);
  const pools = new Map();
  const poolFor = (month) => {
    const key = ctx.seasonal ? month : 0;
    if (!pools.has(key)) pools.set(key, buildPool(foodRows, { diet, avoid, exclude_ids: excludeIds, rules: ctx.rules, month, seasonal: ctx.seasonal, staple: ctx.staple }));
    return pools.get(key);
  };
  const { pool, excluded, staple_found: stapleFound } = poolFor(monthOfDay(0));
  const staples = ["nsima", "porridge", "root", "grain", "baked"].filter((r) => pool[r].length);
  const proteins = ["legume", "fish", "meat", "egg", "milk", "nut"].filter((r) => pool[r].length);
  if (!staples.length || !proteins.length || !(pool.veg.length || pool.fruit.length)) {
    return bad(`Not enough usable foods in the foods table to build a plan (staples: ${staples.length}, protein foods: ${proteins.length}, vegetables or fruit: ${pool.veg.length + pool.fruit.length}). ${avoid.length || diet !== "omnivore" ? "Try fewer 'avoid' words or a less restrictive diet." : "Check that the foods table is loaded."}`);
  }
  const missingRoles = ["nsima", "legume", "veg", "fruit", "oil"].filter((r) => !pool[r].length);
  if (missingRoles.length) warnings.push(`No usable ${missingRoles.join(", ")} foods were found${avoid.length || diet !== "omnivore" ? " with these restrictions" : ""}, so other foods stand in for them.`);

  if (ctx.staple && stapleFound === false) warnings.push(`No ${ctx.staple.replace("_", " or ")} nsima was found in the foods table, so other nsima foods are used. Check the foods table or ask the person what they eat.`);
  const slots = ctx.ramadan ? RAMADAN_SLOTS : SLOTS[meals];
  const cycle = proteinCycleFor(ctx);
  const dinnerStaple = ctx.staplePattern === "varied" ? DINNER_STAPLE : ["nsima"];
  const planDays = [];
  const grocery = new Map();
  const dataGaps = {};
  const dayTotals = [];
  // With a carbohydrate target the day's energy is a result, so the energy reference for adjustments is what the three macro targets imply.
  const energyRef = carbMode ? round(targets.protein_g * 4 + targets.fat_g * 9 + targets.carbs_g * 4) : targets.energy_kcal;
  const activeFilters = [diet !== "omnivore" ? `${diet} diet` : null, avoid.length ? `avoid list: ${avoid.join(", ")}` : null, excludeIds.length ? "excluded food ids" : null, ctx.rules.length ? `dietary rules: ${ctx.rules.join(", ")}` : null, ctx.seasonal ? "seasonal availability" : null, ctx.budget === "low" ? "low budget (no meat)" : null].filter(Boolean);

  for (let d = 0; d < days; d++) {
    const month = monthOfDay(d), date = dateOfDay(d);
    const weekday = date ? WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()] : null;
    const meatFree = !!weekday && ctx.meatlessDays.includes(weekday);
    const built = poolFor(month);
    const dayPool = meatFree ? { ...built.pool, meat: [] } : built.pool;
    const { items: raw } = composeDay(dayPool, d, slots, targets.energy_kcal, { cycle, dinnerStaple });
    solveDay(raw, targets, carbMode);
    const items = finaliseGrams(raw);
    const dayT = totals(items);
    dayTotals.push(dayT);

    const dayWarn = [];
    const eDiff = pctOf(dayT.kcal, targets.energy_kcal), pDiff = pctOf(dayT.protein_g, targets.protein_g), cDiff = pctOf(dayT.carbs_g, targets.carbs_g);
    if (!carbMode && Math.abs(eDiff) > 7) dayWarn.push(`Energy is ${eDiff > 0 ? "above" : "below"} the target by ${Math.abs(eDiff)}%: ${eDiff < 0 ? "portions of these foods are at their limits. Add oil, groundnuts, bread or milk, or raise the number of meals." : "the smallest sensible portions already supply more than the target."}`);
    const atEnergyTarget = !carbMode && eDiff !== null && eDiff >= -3;
    const suggested = [];
    const unresolved = [];
    const dayFilters = meatFree ? [...activeFilters, "meat-free day"] : activeFilters;
    const adjust = (key, diff) => {
      const gap = round(targets[key] - dayT[key], 1);
      const adj = suggestAdjustments({ pool: dayPool, items, slots, key, targets, energyRef, budget: ctx.budget, region: ctx.region, filters: dayFilters });
      suggested.push(...adj.suggestions);
      if (!adj.suggestions.length) unresolved.push({ for: key, shortfall_g: gap, shortfall_percent: Math.abs(diff), reason: adj.reason, blocked_by: adj.blocked_by });
      return { gap, adj };
    };
    if (cDiff !== null && cDiff > TARGET_TOLERANCE.carbs_g && carbMode) dayWarn.push(`Carbohydrate is above the target by ${cDiff}%.`);
    if (cDiff !== null && cDiff < -TARGET_TOLERANCE.carbs_g) {
      const { gap, adj } = adjust("carbs_g", cDiff);
      dayWarn.push(`Carbohydrate is below the target by ${Math.abs(cDiff)}% (${dayT.carbs_g} g of ${targets.carbs_g} g).${shortfallText("carbs_g", gap, adj, atEnergyTarget)}`);
    }
    if (pDiff !== null && pDiff > TARGET_TOLERANCE.protein_g) dayWarn.push(`Protein is above the target by ${pDiff}%.`);
    if (pDiff !== null && pDiff < -TARGET_TOLERANCE.protein_g) {
      const proteinItems = items.filter((i) => i.kind === "protein");
      const atLimits = proteinItems.length > 0 && proteinItems.every((i) => i.g >= i.max - 2.5);
      const { gap, adj } = adjust("protein_g", pDiff);
      dayWarn.push(`Protein is below the target by ${Math.abs(pDiff)}% (${dayT.protein_g} g of ${targets.protein_g} g).${atLimits ? " The protein foods are already at their portion limits." : ""}${shortfallText("protein_g", gap, adj, atEnergyTarget)}`);
    }
    const fDiff = pctOf(dayT.fat_g, targets.fat_g);
    if (Math.abs(fDiff) > 20) {
      let fatText = "";
      if (fDiff < -TARGET_TOLERANCE.fat_g) { const { gap, adj } = adjust("fat_g", fDiff); fatText = shortfallText("fat_g", gap, adj, atEnergyTarget); }
      dayWarn.push(`Fat is ${fDiff > 0 ? "above" : "below"} the target by ${Math.abs(fDiff)}%: the foods chosen carry ${fDiff > 0 ? "more" : "less"} fat than the oil portion can offset.${fatText}`);
    }
    const checks = {};
    for (const [col, limit] of Object.entries(limits)) { checks[col] = { limit, day: dayT[col], within_limit: dayT[col] <= limit }; if (dayT[col] > limit) dayWarn.push(`${col} is ${dayT[col]}, above the limit of ${limit}.`); }

    const mealOut = slots.map(([slot, share]) => {
      const mi = items.filter((i) => i.slot === slot);
      return {
        meal: slot,
        label: MEAL_LABELS[ctx.language][slot] || slot,
        target_kcal: round(targets.energy_kcal * share),
        items: mi.map((i) => ({
          food_id: i.food.id, food: i.food.name, ...(localName(i.food.name) ? { local_name: localName(i.food.name) } : {}), role: i.role, grams: i.g, ...(household(i) ? { household: household(i) } : {}),
          ...(i.food.avail === "peak" ? { availability: "peak season" } : i.food.avail === "in_season" ? { availability: "in season" } : {}),
          kcal: round(amount(i, "kcal")), protein_g: round(amount(i, "protein_g"), 1), carbs_g: round(amount(i, "carbs_g"), 1), fat_g: round(amount(i, "fat_g"), 1),
        })),
        totals: { kcal: round(sumOf(mi, "kcal")), protein_g: round(sumOf(mi, "protein_g"), 1), carbs_g: round(sumOf(mi, "carbs_g"), 1), fat_g: round(sumOf(mi, "fat_g"), 1), fiber_g: round(sumOf(mi, "fiber_g"), 1) },
      };
    });

    for (const i of items) {
      const g = grocery.get(i.food.id) || { food_id: i.food.id, food: i.food.name, role: i.role, grams: 0 };
      g.grams += i.g; grocery.set(i.food.id, g);
      for (const k of NUTRIENTS) if (!MACROS.has(k) && i.food.per100[k] === null) (dataGaps[k] ||= new Set()).add(i.food.name);
    }

    planDays.push({
      day: d + 1,
      ...(date ? { date, weekday } : {}),
      ...(month ? { month: MONTH_NAMES[month - 1], season: seasonOfMonth(month).season } : {}),
      ...(meatFree ? { meat_free_day: true } : {}),
      meals: mealOut,
      totals: dayT,
      macro_percent_of_energy: macroPercentOfEnergy(dayT),
      macro_energy_kcal: round(dayT.protein_g * 4 + dayT.carbs_g * 4 + dayT.fat_g * 9),
      ...(suggested.length ? { suggested_adjustments: suggested } : {}),
      ...(unresolved.length ? { unresolved_shortfalls: unresolved } : {}),
      versus_target: { energy_kcal: { target: targets.energy_kcal, day: dayT.kcal, difference_percent: eDiff }, protein_g: { target: targets.protein_g, day: dayT.protein_g, difference_percent: pDiff }, carbs_g: { target: targets.carbs_g, day: dayT.carbs_g, difference_percent: cDiff }, fat_g: { target: targets.fat_g, day: dayT.fat_g, difference_percent: fDiff } },
      food_groups: [...new Set(items.map((i) => GROUP_OF[i.role]))],
      ...(Object.keys(checks).length ? { limit_checks: checks } : {}),
      warnings: dayWarn,
    });
  }

  const avg = (k) => round(dayTotals.reduce((a, t) => a + t[k], 0) / dayTotals.length, k === "kcal" ? 0 : 1);
  const distinct = new Set([...grocery.keys()]).size;
  const allWarnings = [...warnings, ...new Set(planDays.flatMap((d) => d.warnings.map((w) => `Day ${d.day}: ${w}`)))];
  if (distinct < 12) allWarnings.push(`Only ${distinct} different foods were available for the ${planDays.length}-day plan, so variety is limited.`);

  // How each target fared across the days, using the same tolerances as the day warnings.
  const NAMES = { energy_kcal: "energy", protein_g: "protein", carbs_g: "carbohydrate", fat_g: "fat" };
  const checked = Object.keys(TARGET_TOLERANCE).filter((k) => !(carbMode && k === "energy_kcal")); // with a carbohydrate target, energy is a result
  const mean = (xs) => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : null);
  const byNutrient = Object.fromEntries(checked.map((k) => {
    const diffs = planDays.map((d) => d.versus_target[k].difference_percent).filter((x) => x !== null);
    const avgDiff = mean(diffs);
    return [k, { tolerance_percent: TARGET_TOLERANCE[k], average_difference_percent: avgDiff === null ? null : round(avgDiff, 1), days_outside_tolerance: diffs.filter((x) => Math.abs(x) > TARGET_TOLERANCE[k]).length }];
  }));
  const allWithin = checked.every((k) => byNutrient[k].days_outside_tolerance === 0);
  const misses = checked.filter((k) => byNutrient[k].days_outside_tolerance > 0).map((k) => `${NAMES[k]} was more than ${TARGET_TOLERANCE[k]}% from its target on ${byNutrient[k].days_outside_tolerance} of ${planDays.length} days (average ${byNutrient[k].average_difference_percent > 0 ? "+" : ""}${byNutrient[k].average_difference_percent}%)`);
  const outcome = misses.length ? `In this plan, ${misses.join("; ")}.` : `In this plan, every target was within its tolerance on every day.`;

  // Carbohydrate: was it a target the plan was built to, and did the days reach it?
  const carbDays = planDays.map((d) => d.versus_target.carbs_g.difference_percent);
  const carbOff = planDays.filter((d) => d.versus_target.carbs_g.difference_percent !== null && Math.abs(d.versus_target.carbs_g.difference_percent) > TARGET_TOLERANCE.carbs_g).map((d) => d.day);
  const carbFollowed = carbMode && carbOff.length === 0;
  const avgCarbs = round(mean(dayTotals.map((t) => t.carbs_g)), 1);
  const carbAvgDiff = targets.carbs_g ? round(((avgCarbs - targets.carbs_g) / targets.carbs_g) * 100, 1) : null;
  const carbohydrateTarget = {
    mode: carbMode ? "supplied_g_per_day" : "remainder_of_energy",
    target_g: targets.carbs_g,
    followed: carbFollowed,
    tolerance_percent: TARGET_TOLERANCE.carbs_g,
    average_g: avgCarbs,
    reason: carbMode
      ? (carbFollowed ? `carb_g_per_day was sent and every day is within ${TARGET_TOLERANCE.carbs_g}% of ${targets.carbs_g} g.` : `carb_g_per_day was sent, but day${carbOff.length > 1 ? "s" : ""} ${carbOff.join(", ")} ${carbOff.length > 1 ? "are" : "is"} more than ${TARGET_TOLERANCE.carbs_g}% from ${targets.carbs_g} g, because portion limits stopped the foods reaching it. See the day warnings.`)
      : `false because no carb_g_per_day was sent: portions are sized to the ${targets.energy_kcal} kcal energy target and carbohydrate (${targets.carbs_g} g) is what is left after protein and fat. This is true only when carb_g_per_day is sent and every day lands within ${TARGET_TOLERANCE.carbs_g}% of it. Carbohydrate averaged ${avgCarbs} g a day${carbAvgDiff === null ? "" : `, ${Math.abs(carbAvgDiff)}% ${carbAvgDiff < 0 ? "below" : "above"} that`}; versus_target shows each day.`,
  };

  // Energy is the food table's kcal; the grams of macronutrient supply a little less at 4/4/9.
  const avgKcal = mean(dayTotals.map((t) => t.kcal));
  const avgMacroKcal = mean(dayTotals.map((t) => t.protein_g * 4 + t.carbs_g * 4 + t.fat_g * 9));
  const energyGap = avgKcal ? ((avgKcal - avgMacroKcal) / avgKcal) * 100 : 0;
  const energyBasisNote = energyGap >= 3 ? `Energy is the food table's kcal, which averaged ${round(avgKcal)} kcal a day here. Protein, carbohydrate and fat at 4, 4 and 9 kcal per gram supply about ${round(avgMacroKcal)} kcal (${round(energyGap, 1)}% less), because the table's energy values can include components that 4/4/9 does not, such as fibre. So a day can meet its energy target while its protein, carbohydrate or fat grams, which are built from 4/4/9, fall a little short.` : null;

  const summary = {
    days: planDays.length,
    label: `${planDays.length}-day plan: average per day`,
    average_per_day: Object.fromEntries(NUTRIENTS.map((k) => [k, avg(k)])),
    different_foods: distinct,
    shopping_list: [...grocery.values()].sort((a, b) => b.grams - a.grams).map((g) => ({ ...g, grams: round(g.grams) })),
  };

  return {
    ok: true,
    data: {
      targets,
      options: { days, meals_per_day: ctx.ramadan ? slots.length : meals, diet, avoid, carbohydrate_target_followed: carbFollowed, carbohydrate_target: carbohydrateTarget, start_date: ctx.startDate, language: ctx.language, budget: ctx.budget, staple_pattern: ctx.staplePattern },
      plan: planDays,
      summary,
      week: { note: `Kept for older clients and now identical to summary: it covers the ${planDays.length} days requested, not necessarily a week. Use summary.`, average_per_day: summary.average_per_day, different_foods: summary.different_foods, shopping_list: summary.shopping_list },
      target_check: { all_days_within_tolerance: allWithin, by_nutrient: byNutrient },
      data_gaps: Object.fromEntries(Object.entries(dataGaps).map(([k, set]) => [k, { foods_without_value: [...set].slice(0, 8), note: "The food table has no value for these foods, so the day's total for this nutrient is a minimum." }])),
      dietary_assessment_payload: { days: dayTotals.map((t, i) => ({ date: dateOfDay(i), label: `Day ${i + 1}`, intake: Object.fromEntries(Object.entries(t)) })), note: "POST this to /dietary-assessment with the person's age, sex and life stage for a DRI check (remove 'date' and 'label' if your client is strict)." },
      season: seasonBlock(ctx, pools, poolFor, monthOfDay, days),
      culture: cultureBlock(ctx, stapleFound),
      foods_used: { pool_size: Object.fromEntries(ROLES.map((r) => [r, pool[r].length])), rows_left_out: excluded },
      warnings: allWarnings,
      notes: [...notes, ...(energyBasisNote ? [energyBasisNote] : []), "Foods are used as the Malawi Food Composition Table lists them (cooked or ready to eat). Nsima, porridge and relishes are sized by weight, so the gram amounts matter more than the household measures, which are approximate.", "Limits for sodium, potassium and phosphorus are checked, not enforced. For kidney disease use /renal-nutrition/food-plan; for diabetes use /diabetes/exchange-plan with a dietitian."],
      method: `Foods are chosen by role from Malawian meal patterns and rotated across the days. Grams are then adjusted, within normal portion limits, toward the targets: protein foods toward the protein target, oil toward the fat target, and staples toward the energy (or carbohydrate) target. These are aims, not guarantees: where portion limits stop a target being reached, the gap is shown in versus_target and the warnings, with foods that could help close it. ${outcome}`,
      sources: ["Malawi Food Composition Table (foods table)", "Energy targets: Krause 16th ed. ch. 2 via the energy engine (when computed)", "Household measures: Malawian measures already used by /foods/{id}/serving-sizes"],
      disclaimer: DISCLAIMER,
    },
  };
}

/** Static reference for GET /meal-plan/reference. */
export function mealPlanReference() {
  return {
    ok: true,
    data: {
      purpose: "Builds a 1 to 7 day Malawian meal plan sized to energy, protein, fat and carbohydrate targets, from the foods table.",
      input: {
        energy_kcal: "Daily energy target (800 to 6000). Or send sex, age_years, weight_kg, height_cm and pal_category (the energy engine's other fields also work, such as pregnancy and lactation) and the target is calculated.",
        energy_adjust_kcal: "Optional, -1500 to 1500 added to the energy target (for example -500 for gradual weight loss, +500 for gain).",
        protein_g: "Optional. Or protein_g_per_kg (needs weight_kg), or protein_pct (default 15% of energy).",
        fat_pct: "Optional, 15 to 40 (default 25% of energy).",
        carb_g_per_day: "Optional. Follows this carbohydrate target instead of energy (useful with a clinician's carbohydrate prescription); energy then results from the foods.",
        days: "1 to 7 (default 7).",
        meals_per_day: "3, 4 (default, adds an afternoon snack) or 5 (adds a morning snack).",
        diet: DIETS.join(" | ") + " (default omnivore). vegetarian leaves out fish and meat; vegan also leaves out eggs and milk.",
        avoid: "Up to 20 words; any food whose name contains one is left out (for example [\"fish\", \"groundnut\"] for allergies).",
        exclude_ids: "Up to 100 food ids to leave out.",
        max_sodium_mg: "Optional limits (also max_potassium_mg, max_phosphorus_mg). Checked and flagged, not enforced.",
        start_date: "Optional YYYY-MM-DD. Sets the month for the seasonal calendar, labels each day with its date and weekday, and moves the season on if the plan crosses into a new month.",
        month: "Optional, 1 to 12 or a name (November). Used when there is no start_date. If neither is sent, the current month in Malawi is used.",
        seasonal: "Optional boolean (default true). false ignores the seasonal calendar.",
        region: "Optional: " + Object.keys(REGIONS).join(", ") + ". A broad tendency that sets the usual staple (cassava or maize) and, on the lake, puts fish first in the relish rotation. staple_preference overrides it.",
        staple_preference: "Optional: " + STAPLE_PREFERENCES.join(", ") + ". Chooses which kind of nsima is used when the foods table has it.",
        staple_pattern: "nsima_twice (default: nsima at lunch and dinner, the usual Malawian pattern) or varied (rice or a root at some dinners).",
        dietary_rules: "Optional list from " + Object.keys(DIETARY_RULES).join(", ") + ". halal and no_pork leave out pork and pig products; halal also leaves out alcohol, gelatine and blood. no_beef leaves out beef.",
        meatless_days: "Optional list of weekdays with no meat (fish, eggs and milk still used). Needs start_date.",
        ramadan: "Optional boolean. Builds the day as suhoor, iftar, dinner and a late snack instead of regular meals.",
        language: "en (default) or ny: meal names in Chichewa. Local food names from the foods table are always shown as local_name.",
        budget: "standard (default) or low (no meat in the relish rotation; beans, small fish, eggs, groundnuts and leafy vegetables).",
      },
      seasonal_calendar: SEASONAL_RULES.map((r) => ({ id: r.id, left_out_outside_months: r.hard ? r.hard.map((m) => MONTH_NAMES[m - 1]) : null, peak_months: r.peak ? r.peak.map((m) => MONTH_NAMES[m - 1]) : null, all_year: !!r.yearRound, confidence: r.confidence })),
      seasonal_sources: SEASON_SOURCES,
      seasonal_limits: "Compiled from published sources, not measured data; availability varies by district, altitude, irrigation and year.",
      age: "People aged 2 years and over. Infants and toddlers are refused: use /paediatric/plan and complementary feeding guidance.",
      roles: ROLES.map((r) => ({ role: r, group: GROUP_OF[r], portion_limits_g: r === "oil" ? { min: 3, max: 30 } : LIMITS[r] ? { min: LIMITS[r][0], max: LIMITS[r][1] } : null, household: HOUSEHOLD[r] || null })),
      meal_patterns: { breakfast: "porridge, root or bread/fritter, with egg, milk or groundnuts, and fruit", lunch_and_dinner: "nsima (or rice or root at dinner) with a vegetable relish, a protein relish (beans, fish, meat or insects, egg) and a little oil", snacks: "fruit, milk, groundnuts, bread or a root", energy_shares: SLOTS },
      food_selection: "Only foods that are cooked, ready to eat or fresh fruit are used. Raw items, flours, dried powders, baby foods and rows whose energy does not match their own macronutrients (more than 35% apart) are left out and counted in foods_used.rows_left_out.",
      suggested_adjustments: {
        where: "plan[].suggested_adjustments (a list, present only on a day that is below its protein, carbohydrate or fat target by more than the tolerance) and plan[].unresolved_shortfalls (present when a below-target nutrient has no suitable adjustment).",
        types: { replacement: "Take some or all of one food in the day out and put a different, fresh food in its place in the same meal. Energy-aware: it is preferred when the day already meets its energy target.", addition: "Add a portion of a food to the day." },
        fields: {
          for: "protein_g | carbs_g | fat_g: the shortfall this option addresses.",
          type: "replacement | addition.",
          "food_id, food, role, grams, household": "The suggested food and portion (kept for older clients). The same data is in suggested, which also gives the meal and, when it applies, availability (in season or peak season).",
          original: "Replacements only (null for additions): the food being replaced, its meal, grams_in_plan, replace_grams (how much comes out), remaining_grams, household, and removes (the nutrient and kcal that come out).",
          adds: "What the suggested food contributes on its own: the nutrient in grams and kcal.",
          net_change: "What the day gains or loses overall: for a replacement, adds minus removes.",
          projected_day_totals: "All the day's nutrients after the change, worked from the foods table. A nutrient the table has no value for counts as 0, so those totals are minimums (incomplete_nutrients lists them).",
          projected_macro_percent_of_energy: "Protein, carbohydrate and fat as a share of energy after the change, by the same calculation as the day's own macro_percent_of_energy.",
          projected_versus_target: "Percent difference from target after the change for energy_kcal, protein_g, carbs_g and fat_g.",
          energy_check: "reference_kcal, tolerance_percent, projected_kcal and within_tolerance. The reference is the energy target, or in a carb_g_per_day plan the energy the three macro targets imply.",
          corrects_shortfall: "true when the nutrient is back within its tolerance after the change; false for a partial correction.",
          closes_percent_of_gap: "How much of the shortfall the change closes (net_change as a percent of the gap).",
          reason: "One sentence stating the swap or addition and its effect on the day.",
        },
        rules: [
          "Foods come only from the day's usable pool, so diet, avoid, exclude_ids, dietary_rules, season, meatless_days and (for budget low) meat are respected. Nothing excluded is suggested.",
          "Each option is projected onto the whole day. It is kept only if energy stays within " + TARGET_TOLERANCE.energy_kcal + "% of the reference (or, when the day is already outside, moves closer to it), the nutrient does not overshoot its tolerance, and no other macronutrient that was within tolerance is pushed outside it.",
          "An addition must close at least half of the gap. A replacement can only bring in as much as the food it removes, so it must close at least 30%; below 100% it is marked corrects_shortfall false.",
          "Ranking: fully corrects the gap, then closest to the energy reference, then in season, then fish first on the lake, then cheaper roles, then closeness to target. Up to 2 replacements and 2 additions per nutrient.",
          "A replacement always keeps a staple or relish in the meal: a main staple is only removed entirely when another staple is in the same meal.",
        ],
        unresolved_shortfalls: "When no option qualifies: for, shortfall_g, shortfall_percent, reason (why, from the checks that failed) and blocked_by (no_foods_available, portion_limits, energy_above_tolerance, energy_below_tolerance, protein_out_of_tolerance, carbohydrate_out_of_tolerance, fat_out_of_tolerance, overshoots_target). The day's warning carries the same reason.",
        limits: "A planning aid built from the foods table's values. Portions are suggestions, not prescriptions, and the projections assume the rest of the day is eaten as planned.",
      },
      tolerances: "A day is flagged when energy is more than 7% from target (carbohydrate 10% in carbohydrate mode), protein more than 10%, or fat more than 20%.",
      sources: ["Malawi Food Composition Table (foods table)", "Krause 16th ed. ch. 2 (energy)", "IOM AMDR for the macronutrient defaults"],
      disclaimer: DISCLAIMER,
    },
  };
}
