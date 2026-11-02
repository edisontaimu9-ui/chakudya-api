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
  if (/\b(leaves|leaf)\b/.test(n)) return READY.test(n) && !/\b(raw|uncooked)\b/.test(n) ? "veg" : null;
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
  const pool = Object.fromEntries(ROLES.map((r) => [r, []]));
  const excluded = { not_ready_or_unknown: 0, energy_mismatch: 0, diet_or_avoid: 0 };
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const role = classifyFood(row);
    if (!role) { excluded.not_ready_or_unknown++; continue; }
    if (!energyConsistent(row)) { excluded.energy_mismatch++; continue; }
    const name = norm(row.food_name);
    const dietOut = (diet !== "omnivore" && (role === "fish" || role === "meat")) || (diet === "vegan" && (role === "egg" || role === "milk"));
    if (dietOut || skipIds.has(String(row.id)) || avoid.some((a) => name.includes(a))) { excluded.diet_or_avoid++; continue; }
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    pool[role].push({
      id: row.id,
      name: String(row.food_name).replace(/^\{+|\}+\*?$/g, "").trim(),
      role,
      leafy: /\b(leaves|leaf)\b/i.test(row.food_name),
      per100: Object.fromEntries(NUTRIENTS.map((k) => [k, rowValue(row, k)])),
    });
  }
  pool.oil.sort((a, b) => Number(/\boil\b/i.test(b.name)) - Number(/\boil\b/i.test(a.name))); // cooking oil before margarine
  for (const r of ROLES.filter((x) => x !== "oil")) pool[r].sort((a, b) => (r === "veg" ? Number(b.leafy) - Number(a.leafy) : 0) || (Number(a.id) - Number(b.id)) || String(a.id).localeCompare(String(b.id)));
  return { pool, excluded };
}

// ── Targets ───────────────────────────────────────────────────────────────────────────────────────

const DIETS = ["omnivore", "vegetarian", "vegan"];

/** Validates the request and resolves energy, protein, fat and carbohydrate targets. */
export function parseMealPlanRequest(body) {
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
  protein = round(protein);
  if (weight !== null && ageYears !== null && ageYears >= 18 && protein / weight < 0.8) warnings.push(`The protein target is ${round(protein / weight, 2)} g/kg, below the adult RDA of 0.8 g/kg.`);

  // Fat and carbohydrate
  const fatPct = body.fat_pct === undefined ? 25 : num(body.fat_pct);
  if (fatPct === null || fatPct < 15 || fatPct > 40) return bad("'fat_pct' must be a number from 15 to 40 (% of energy)");
  const fat = round((energy * fatPct) / 900);
  let carbs = round((energy - protein * 4 - fat * 9) / 4);
  let carbSource = "the rest of the energy";
  let carbMode = false;
  if (body.carb_g_per_day !== undefined) {
    const c = num(body.carb_g_per_day);
    if (c === null || c < 30 || c > 800) return bad("'carb_g_per_day' must be a number from 30 to 800");
    carbMode = true; carbs = round(c); carbSource = "supplied (g/day)";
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

  return { ok: true, data: { days, meals, diet, avoid, excludeIds, ageYears, targets: { energy_kcal: energy, protein_g: protein, fat_g: fat, carbs_g: carbs, energy_source: energySource, protein_source: proteinSource, fat_source: `${fatPct}% of energy`, carbs_source: carbSource }, carbMode, limits, warnings, notes } };
}

// ── Day construction ──────────────────────────────────────────────────────────────────────────────

const SLOTS = {
  3: [["breakfast", 0.25], ["lunch", 0.4], ["dinner", 0.35]],
  4: [["breakfast", 0.25], ["lunch", 0.35], ["afternoon_snack", 0.1], ["dinner", 0.3]],
  5: [["breakfast", 0.2], ["morning_snack", 0.1], ["lunch", 0.3], ["afternoon_snack", 0.1], ["dinner", 0.3]],
};
const PROTEIN_CYCLE = ["legume", "fish", "legume", "meat", "egg", "fish", "legume", "meat"];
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
function composeDay(pool, d, slots, energy) {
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
  let lunchProtein = null;
  for (const [slot, share] of slots) {
    const kcal = energy * share;
    if (slot === "breakfast") {
      for (const [r, k, s] of BREAKFAST[d % BREAKFAST.length]) add(slot, kcal, chainFor(r, k), kindOf(k), s, d, Array.isArray(r) ? d : 0);
      add(slot, kcal, "nut", "boost", 0, d);
    } else if (slot === "lunch" || slot === "dinner") {
      const staple = slot === "lunch" ? "nsima" : DINNER_STAPLE[d % DINNER_STAPLE.length];
      add(slot, kcal, [staple, ...STAPLE_FALLBACK], "filler", 0.52, d + (slot === "dinner" ? 1 : 0));
      let proteinRole = firstRole(pool, PROTEIN_CYCLE, (d + (slot === "dinner" ? 3 : 0)) % PROTEIN_CYCLE.length);
      if (slot === "dinner" && proteinRole === lunchProtein) {
        const other = PROTEIN_CYCLE.filter((r) => r !== lunchProtein && pool[r]?.length);
        if (other.length) proteinRole = other[(d + 1) % other.length];
      }
      const p = add(slot, kcal, [proteinRole || "legume", "fish", "meat", "egg", "milk", "nut"], "protein", 0.26, d + (slot === "dinner" ? 2 : 0));
      if (slot === "lunch" && p) lunchProtein = p.role;
      add(slot, kcal, "veg", "fixed", 0.15, d + (slot === "dinner" ? 3 : 0));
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

const household = (it) => {
  const h = HOUSEHOLD[it.role];
  if (!h) return null;
  const approx = Math.max(round((it.g / h.g) * 2) / 2, 0.5);
  return `about ${approx} x ${h.unit} (${h.g} g)`;
};

const totals = (items) => {
  const out = {};
  for (const k of NUTRIENTS) out[k] = round(sumOf(items, k), k === "kcal" ? 0 : 1);
  return out;
};

const pctOf = (cur, target) => (target ? round(((cur - target) / target) * 100, 1) : null);

// ── Generate ──────────────────────────────────────────────────────────────────────────────────────

/** Builds the plan. Returns { ok, data } or { ok: false, error }. */
export function generateMealPlan(body, foodRows) {
  const req = parseMealPlanRequest(body);
  if (!req.ok) return req;
  const { days, meals, diet, avoid, excludeIds, targets, carbMode, limits, warnings, notes } = req.data;

  const { pool, excluded } = buildPool(foodRows, { diet, avoid, exclude_ids: excludeIds });
  const staples = ["nsima", "porridge", "root", "grain", "baked"].filter((r) => pool[r].length);
  const proteins = ["legume", "fish", "meat", "egg", "milk", "nut"].filter((r) => pool[r].length);
  if (!staples.length || !proteins.length || !(pool.veg.length || pool.fruit.length)) {
    return bad(`Not enough usable foods in the foods table to build a plan (staples: ${staples.length}, protein foods: ${proteins.length}, vegetables or fruit: ${pool.veg.length + pool.fruit.length}). ${avoid.length || diet !== "omnivore" ? "Try fewer 'avoid' words or a less restrictive diet." : "Check that the foods table is loaded."}`);
  }
  const missingRoles = ["nsima", "legume", "veg", "fruit", "oil"].filter((r) => !pool[r].length);
  if (missingRoles.length) warnings.push(`No usable ${missingRoles.join(", ")} foods were found${avoid.length || diet !== "omnivore" ? " with these restrictions" : ""}, so other foods stand in for them.`);

  const slots = SLOTS[meals];
  const planDays = [];
  const grocery = new Map();
  const dataGaps = {};
  const dayTotals = [];

  for (let d = 0; d < days; d++) {
    const { items: raw } = composeDay(pool, d, slots, targets.energy_kcal);
    solveDay(raw, targets, carbMode);
    const items = finaliseGrams(raw);
    const dayT = totals(items);
    dayTotals.push(dayT);

    const dayWarn = [];
    const eDiff = pctOf(dayT.kcal, targets.energy_kcal), pDiff = pctOf(dayT.protein_g, targets.protein_g), cDiff = pctOf(dayT.carbs_g, targets.carbs_g);
    if (!carbMode && Math.abs(eDiff) > 7) dayWarn.push(`Energy is ${eDiff > 0 ? "above" : "below"} the target by ${Math.abs(eDiff)}%: ${eDiff < 0 ? "portions of these foods are at their limits. Add oil, groundnuts, bread or milk, or raise the number of meals." : "the smallest sensible portions already supply more than the target."}`);
    if (carbMode && Math.abs(cDiff) > 10) dayWarn.push(`Carbohydrate is ${cDiff > 0 ? "above" : "below"} the target by ${Math.abs(cDiff)}%.`);
    if (Math.abs(pDiff) > 10) dayWarn.push(`Protein is ${pDiff > 0 ? "above" : "below"} the target by ${Math.abs(pDiff)}%${pDiff < 0 ? ": the protein foods are at their portion limits. Add another protein dish." : "."}`);
    const fDiff = pctOf(dayT.fat_g, targets.fat_g);
    if (Math.abs(fDiff) > 20) dayWarn.push(`Fat is ${fDiff > 0 ? "above" : "below"} the target by ${Math.abs(fDiff)}%: the foods chosen carry ${fDiff > 0 ? "more" : "less"} fat than the oil portion can offset.`);
    const checks = {};
    for (const [col, limit] of Object.entries(limits)) { checks[col] = { limit, day: dayT[col], within_limit: dayT[col] <= limit }; if (dayT[col] > limit) dayWarn.push(`${col} is ${dayT[col]}, above the limit of ${limit}.`); }

    const mealOut = slots.map(([slot, share]) => {
      const mi = items.filter((i) => i.slot === slot);
      return {
        meal: slot,
        target_kcal: round(targets.energy_kcal * share),
        items: mi.map((i) => ({
          food_id: i.food.id, food: i.food.name, role: i.role, grams: i.g, ...(household(i) ? { household: household(i) } : {}),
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

    const kcalTotal = Math.max(dayT.kcal, 1);
    planDays.push({
      day: d + 1,
      meals: mealOut,
      totals: dayT,
      macro_percent_of_energy: { protein: round((dayT.protein_g * 400) / kcalTotal), carbohydrate: round((dayT.carbs_g * 400) / kcalTotal), fat: round((dayT.fat_g * 900) / kcalTotal) },
      versus_target: { energy_kcal: { target: targets.energy_kcal, day: dayT.kcal, difference_percent: eDiff }, protein_g: { target: targets.protein_g, day: dayT.protein_g, difference_percent: pDiff }, carbs_g: { target: targets.carbs_g, day: dayT.carbs_g, difference_percent: cDiff }, fat_g: { target: targets.fat_g, day: dayT.fat_g, difference_percent: fDiff } },
      food_groups: [...new Set(items.map((i) => GROUP_OF[i.role]))],
      ...(Object.keys(checks).length ? { limit_checks: checks } : {}),
      warnings: dayWarn,
    });
  }

  const avg = (k) => round(dayTotals.reduce((a, t) => a + t[k], 0) / dayTotals.length, k === "kcal" ? 0 : 1);
  const distinct = new Set([...grocery.keys()]).size;
  const allWarnings = [...warnings, ...new Set(planDays.flatMap((d) => d.warnings.map((w) => `Day ${d.day}: ${w}`)))];
  if (distinct < 12) allWarnings.push(`Only ${distinct} different foods were available for the week, so variety is limited.`);

  return {
    ok: true,
    data: {
      targets,
      options: { days, meals_per_day: meals, diet, avoid, carbohydrate_target_followed: carbMode },
      plan: planDays,
      week: {
        average_per_day: Object.fromEntries(NUTRIENTS.map((k) => [k, avg(k)])),
        different_foods: distinct,
        shopping_list: [...grocery.values()].sort((a, b) => b.grams - a.grams).map((g) => ({ ...g, grams: round(g.grams) })),
      },
      data_gaps: Object.fromEntries(Object.entries(dataGaps).map(([k, set]) => [k, { foods_without_value: [...set].slice(0, 8), note: "The food table has no value for these foods, so the day's total for this nutrient is a minimum." }])),
      dietary_assessment_payload: { days: dayTotals.map((t, i) => ({ date: null, label: `Day ${i + 1}`, intake: Object.fromEntries(Object.entries(t)) })), note: "POST this to /dietary-assessment with the person's age, sex and life stage for a DRI check (remove 'date' and 'label' if your client is strict)." },
      foods_used: { pool_size: Object.fromEntries(ROLES.map((r) => [r, pool[r].length])), rows_left_out: excluded },
      warnings: allWarnings,
      notes: [...notes, "Foods are used as the Malawi Food Composition Table lists them (cooked or ready to eat). Nsima, porridge and relishes are sized by weight, so the gram amounts matter more than the household measures, which are approximate.", "Limits for sodium, potassium and phosphorus are checked, not enforced. For kidney disease use /renal-nutrition/food-plan; for diabetes use /diabetes/exchange-plan with a dietitian."],
      method: "Foods are chosen by role from Malawian meal patterns and rotated across the days; grams are then adjusted so protein foods meet the protein target, oil the fat target, and staples the energy (or carbohydrate) target, within normal portion limits.",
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
      },
      age: "People aged 2 years and over. Infants and toddlers are refused: use /paediatric/plan and complementary feeding guidance.",
      roles: ROLES.map((r) => ({ role: r, group: GROUP_OF[r], portion_limits_g: r === "oil" ? { min: 3, max: 30 } : LIMITS[r] ? { min: LIMITS[r][0], max: LIMITS[r][1] } : null, household: HOUSEHOLD[r] || null })),
      meal_patterns: { breakfast: "porridge, root or bread/fritter, with egg, milk or groundnuts, and fruit", lunch_and_dinner: "nsima (or rice or root at dinner) with a vegetable relish, a protein relish (beans, fish, meat or insects, egg) and a little oil", snacks: "fruit, milk, groundnuts, bread or a root", energy_shares: SLOTS },
      food_selection: "Only foods that are cooked, ready to eat or fresh fruit are used. Raw items, flours, dried powders, baby foods and rows whose energy does not match their own macronutrients (more than 35% apart) are left out and counted in foods_used.rows_left_out.",
      tolerances: "A day is flagged when energy is more than 7% from target (carbohydrate 10% in carbohydrate mode), protein more than 10%, or fat more than 20%.",
      sources: ["Malawi Food Composition Table (foods table)", "Krause 16th ed. ch. 2 (energy)", "IOM AMDR for the macronutrient defaults"],
      disclaimer: DISCLAIMER,
    },
  };
}
