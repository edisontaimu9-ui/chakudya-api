// Burn nutrition calculators (POST /burns/*, GET /burns/reference), moved from the MCP server's burn tools.
//
// The formulas live here. Every coefficient, cut-off, dose and reference text is read from the clinical_reference_values table
// (condition = 'burns', seeded by sql/039). The Worker loads the rows in index.js and passes them in as `ref`, so every function
// below is pure: it never touches the database itself, apart from loadBurnReference at the bottom, which takes the db client.
//
// Sources: Rousseau et al, Clin Nutr 2013;32:497-502 (ESPEN endorsed recommendations); Abillama F., Medical Nutrition Therapy in
// Burns (LAUMCRH teaching deck); Mrazek AA, Simpson P, Lee JO, Nutrition in Pediatric Burns, Semin Plast Surg 2024;38:125-132.
// No predictive equation is accurate: indirect calorimetry is the gold standard and these are fallbacks.

const CONDITION = "burns";
const REF_TTL_MS = 5 * 60 * 1000;

const round = (x, d = 0) => { const f = 10 ** d; return Math.round((x + Number.EPSILON) * f) / f; };
const present = (v) => v !== undefined && v !== null && v !== "";
const readBool = (v) => v === true || v === "true" || v === 1 || v === "1" || v === "yes";
const fail = (error, status = 400) => ({ ok: false, error, status });
const isObj = (x) => x && typeof x === "object" && !Array.isArray(x);

class RefError extends Error {}

function readNum(inp, key, { min = null, minExclusive = false, max = null, required = false } = {}) {
  if (!present(inp[key])) return required ? { error: `'${key}' is required` } : { value: undefined };
  const v = typeof inp[key] === "number" ? inp[key] : Number(inp[key]);
  if (!Number.isFinite(v)) return { error: `'${key}' must be a number` };
  if (min !== null && (minExclusive ? v <= min : v < min)) return { error: `'${key}' must be ${minExclusive ? "greater than" : "at least"} ${min}` };
  if (max !== null && v > max) return { error: `'${key}' must be at most ${max}` };
  return { value: v };
}

/** Reads several numeric fields; returns { values } or { error } for the first bad one. */
function readAll(inp, spec) {
  if (!isObj(inp)) return { error: "Send a JSON object" };
  const values = {};
  for (const [key, opts] of Object.entries(spec)) {
    const r = readNum(inp, key, opts);
    if (r.error) return { error: r.error };
    values[key] = r.value;
  }
  return { values };
}

// ── reference rows ───────────────────────────────────────────────────────────

/** rows: clinical_reference_values rows for condition 'burns'. Returns a small lookup object. */
export function indexReference(rows) {
  const byTopic = new Map();
  for (const r of rows) {
    const row = {
      ...r,
      band_min: present(r.band_min) ? Number(r.band_min) : null,
      band_max: present(r.band_max) ? Number(r.band_max) : null,
      min_inclusive: r.min_inclusive !== false,
      max_inclusive: r.max_inclusive === true,
      sort_order: Number(r.sort_order) || 0,
      value: typeof r.value === "string" ? JSON.parse(r.value) : r.value,
    };
    if (!byTopic.has(row.topic)) byTopic.set(row.topic, []);
    byTopic.get(row.topic).push(row);
  }
  for (const list of byTopic.values()) list.sort((a, b) => a.sort_order - b.sort_order);
  return { byTopic };
}

const inBand = (row, x) => {
  if (row.band_min !== null && !(row.min_inclusive ? x >= row.band_min : x > row.band_min)) return false;
  if (row.band_max !== null && !(row.max_inclusive ? x <= row.band_max : x < row.band_max)) return false;
  return true;
};

const topicRows = (ref, topic) => ref.byTopic.get(topic) ?? [];

/** One constant row's value. A missing row means the table was edited or not seeded, which is reported as a 503. */
function need(ref, topic, key) {
  const row = topicRows(ref, topic).find((r) => r.item_key === key);
  if (!row) throw new RefError(`Reference value burns/${topic}/${key} is missing from clinical_reference_values. Run sql/039_add_clinical_reference_values.sql in Supabase (or restore the row).`);
  return row.value;
}

/** The row of a banded topic that holds x, optionally among rows passing `filter`. null when no band holds it. */
function band(ref, topic, x, filter = () => true) {
  return topicRows(ref, topic).filter(filter).find((r) => inBand(r, x)) ?? null;
}
function needBand(ref, topic, x, filter) {
  const row = band(ref, topic, x, filter);
  if (!row) throw new RefError(`No row in burns/${topic} covers ${x}. Check the band columns in clinical_reference_values.`);
  return row;
}

const guard = (fn) => (inp, ref) => {
  try { return fn(inp, ref); } catch (e) { if (e instanceof RefError) return fail(e.message, 503); throw e; }
};

function finish(ref, data, citationKey, disclaimerKey = "disclaimer_adult") {
  return { ok: true, data: { ...data, disclaimer: need(ref, "meta", disclaimerKey).text, citation: need(ref, "citation", citationKey).text } };
}

// ── Parkland / Baxter ────────────────────────────────────────────────────────

export const computeParkland = guard((inp, ref) => {
  const r = readAll(inp, {
    weight_kg: { required: true, min: 0, minExclusive: true },
    tbsa_burned_percent: { required: true, min: 0, max: 100 },
    hours_since_burn: { min: 0 },
  });
  if (r.error) return fail(r.error);
  const { weight_kg, tbsa_burned_percent, hours_since_burn } = r.values;
  const p = need(ref, "parkland", "formula");
  const H = p.first_period_hours, T = p.total_hours;

  const totalMl = p.ml_per_kg_per_percent_tbsa * weight_kg * tbsa_burned_percent;
  const firstMl = totalMl * p.first_fraction;
  const nextMl = totalMl * (1 - p.first_fraction);
  const firstRate = firstMl / H;
  const nextRate = nextMl / (T - H);

  const notes = [];
  if (tbsa_burned_percent <= p.indicated_above_tbsa_percent) notes.push(p.note_below_threshold);

  let remaining;
  if (hours_since_burn !== undefined) {
    if (hours_since_burn < H) {
      remaining = {
        [`remaining_ml_in_first_${H}h_window`]: Math.max(0, firstMl - hours_since_burn * firstRate),
        [`hours_remaining_in_first_${H}h_window`]: H - hours_since_burn,
      };
    } else if (hours_since_burn < T) {
      const elapsed = hours_since_burn - H;
      remaining = {
        [`remaining_ml_in_next_${T - H}h_window`]: Math.max(0, nextMl - elapsed * nextRate),
        [`hours_remaining_in_${T}h_period`]: T - hours_since_burn,
      };
    } else {
      notes.push(p.note_window_elapsed);
    }
  }

  return finish(ref, {
    [`total_${T}h_ml`]: Math.round(totalMl),
    [`first_${H}h_ml`]: Math.round(firstMl),
    [`first_${H}h_rate_ml_per_hr`]: Math.round(firstRate),
    [`next_${T - H}h_ml`]: Math.round(nextMl),
    [`next_${T - H}h_rate_ml_per_hr`]: Math.round(nextRate),
    ...(remaining ? { remaining } : {}),
    formula: p.formula_text,
    notes,
  }, "parkland");
});

// ── Energy: Toronto (adult) / weight-only Schofield (pediatric) ─────────────

export const computeBurnEnergy = guard((inp, ref) => {
  const r = readAll(inp, {
    weight_kg: { required: true, min: 0, minExclusive: true },
    height_cm: { required: true, min: 0, minExclusive: true },
    age_years: { required: true, min: 0 },
    tbsa_burned_percent: { min: 0, max: 100 },
    kcal_intake_past_24h: { min: 0 },
    body_temp_c: {},
    days_post_burn: { min: 0 },
  });
  if (r.error) return fail(r.error);
  if (inp.sex !== "male" && inp.sex !== "female") return fail("'sex' must be 'male' or 'female'");
  const { weight_kg, height_cm, age_years, tbsa_burned_percent, kcal_intake_past_24h, body_temp_c, days_post_burn } = r.values;
  const sex = inp.sex;
  const adultFrom = need(ref, "population", "adult_from_age_years").years;

  if (age_years < adultFrom) {
    const row = needBand(ref, "schofield_weight_only", age_years, (x) => x.value.sex === sex);
    const v = row.value;
    const kcal = v.slope * weight_kg + v.intercept;
    return finish(ref, {
      population: "pediatric",
      age_band: v.age_band,
      estimated_kcal_per_day: Math.round(kcal),
      formula: `Schofield (weight-only, ${v.age_band}): ${v.formula}`,
      note: need(ref, "pediatric_equations", "pediatric_note").text,
    }, "energy_pediatric");
  }

  const missing = [];
  if (tbsa_burned_percent === undefined) missing.push("tbsa_burned_percent");
  if (kcal_intake_past_24h === undefined) missing.push("kcal_intake_past_24h");
  if (body_temp_c === undefined) missing.push("body_temp_c");
  if (days_post_burn === undefined) missing.push("days_post_burn");
  if (missing.length > 0) return fail(`Adult (Toronto equation) requires: ${missing.join(", ")}.`);

  const hb = need(ref, "toronto", sex === "male" ? "harris_benedict_male" : "harris_benedict_female");
  const basal = hb.const + hb.weight * weight_kg + hb.height * height_cm + hb.age * age_years;
  const t = need(ref, "toronto", "equation");
  const ree = t.intercept + t.tbsa * tbsa_burned_percent + t.kcal_intake_past_24h * kcal_intake_past_24h + t.harris_benedict * basal + t.body_temp_c * body_temp_c + t.days_post_burn * days_post_burn;

  const rapid = need(ref, "toronto", "reference_rapid_formula");
  const cur = need(ref, "toronto", "reference_curreri");
  const curreriKcal = cur.kcal_per_kg * weight_kg + cur.kcal_per_percent_tbsa * tbsa_burned_percent;

  return finish(ref, {
    population: "adult",
    harris_benedict_basal_kcal: Math.round(basal),
    toronto_ree_kcal: Math.round(ree),
    formula: t.formula_text,
    reference_only_rapid_formula_kcal_range: { low: rapid.kcal_per_kg_low * weight_kg, high: rapid.kcal_per_kg_high * weight_kg, note: rapid.note },
    reference_only_curreri_kcal: { value: Math.round(curreriKcal), formula: cur.formula_text, note: cur.note },
    note: t.note,
  }, "energy_adult");
});

// ── Protein ──────────────────────────────────────────────────────────────────

export const computeBurnProtein = guard((inp, ref) => {
  const r = readAll(inp, { tbsa_burned_percent: { required: true, min: 0, max: 100 }, weight_kg: { min: 0, minExclusive: true } });
  if (r.error) return fail(r.error);
  const { tbsa_burned_percent, weight_kg } = r.values;
  const totals = (range) => (weight_kg ? { low: Math.round(range.low * weight_kg), high: Math.round(range.high * weight_kg) } : undefined);

  if (readBool(inp.is_pediatric)) {
    const p = need(ref, "protein_pediatric", "range");
    const range = { low: p.low, high: p.high };
    return finish(ref, { protein_g_per_kg_per_day_range: range, total_grams_per_day_range: totals(range), note: p.note }, "protein_pediatric");
  }

  const b = needBand(ref, "protein_adult_by_tbsa", tbsa_burned_percent).value;
  const range = { low: b.low, high: b.high };
  const g = need(ref, "protein_adult_general", "range");
  return finish(ref, {
    burn_size_band_percent: b.band_label,
    protein_g_per_kg_per_day_range: range,
    total_grams_per_day_range: totals(range),
    non_protein_calorie_to_nitrogen_ratio: b.npc_n_ratio,
    general_adult_range_g_per_kg_per_day: { low: g.low, high: g.high },
    adequacy_can_be_evaluated_by: need(ref, "protein_adequacy", "indicators").items,
  }, "protein_adult");
});

// ── Nitrogen balance ─────────────────────────────────────────────────────────

export const computeBurnNitrogenBalance = guard((inp, ref) => {
  const r = readAll(inp, {
    protein_intake_g: { required: true, min: 0 },
    uun_g: { required: true, min: 0 },
    open_wound_percent: { min: 0, max: 100 },
    weight_kg: { min: 0, minExclusive: true },
  });
  if (r.error) return fail(r.error);
  const { protein_intake_g, uun_g, open_wound_percent, weight_kg } = r.values;
  const f = need(ref, "nitrogen_balance", "formula");
  const balance = protein_intake_g / f.protein_to_nitrogen_divisor - uun_g / f.uun_divisor + f.constant_g;

  let loss;
  if (open_wound_percent !== undefined) {
    const b = needBand(ref, "nitrogen_loss_burned_tissue", open_wound_percent, (x) => x.item_key.startsWith("open_")).value;
    loss = {
      band: b.band_label,
      g_nitrogen_per_kg_per_day: b.g_n_per_kg_per_day,
      total_g_per_day: weight_kg ? Math.round(b.g_n_per_kg_per_day * weight_kg * 100) / 100 : undefined,
      note: need(ref, "nitrogen_loss_burned_tissue", "note").text,
    };
  }
  return finish(ref, {
    nitrogen_balance_g_per_day: Math.round(balance * 100) / 100,
    interpretation: balance > 0 ? "positive (anabolic)" : balance < 0 ? "negative (catabolic)" : "neutral",
    formula: f.formula_text,
    ...(loss ? { estimated_burned_tissue_nitrogen_loss: loss } : {}),
  }, "nitrogen_balance");
});

// ── Micronutrients ───────────────────────────────────────────────────────────

export const computeBurnMicronutrients = guard((inp, ref) => {
  const r = readAll(inp, {
    tbsa_burned_percent: { required: true, min: 0, max: 100 },
    bmi: { min: 0, minExclusive: true },
    age_years: { min: 0 },
    open_wound_percent: { min: 0, max: 100 },
  });
  if (r.error) return fail(r.error);
  const { tbsa_burned_percent, bmi, age_years } = r.values;
  const malnourished = readBool(inp.chronically_malnourished);
  const g = need(ref, "micronutrients", "guidance");
  const crit = need(ref, "micronutrients", "vitamin_a_half_dose_criteria");
  const halfDose = (bmi !== undefined && bmi < crit.bmi_below) || (age_years !== undefined && age_years < crit.age_below_years) || malnourished;
  const duration = needBand(ref, "micronutrients", tbsa_burned_percent, (x) => x.item_key.startsWith("trace_duration_")).value.duration;
  const a = g.vitamin_a;
  return finish(ref, {
    multivitamin: g.multivitamin,
    vitamin_a: {
      standard_dose: a.standard_dose,
      half_dose_and_discontinue_recommended: halfDose,
      half_dose_criteria: a.half_dose_criteria,
      discontinue_when: a.discontinue_when,
      caution: a.caution,
    },
    vitamin_c: g.vitamin_c,
    vitamin_d: g.vitamin_d,
    vitamin_e: g.vitamin_e,
    trace_elements_iv_repletion: {
      duration_by_burn_size: duration,
      duration_table: g.trace_elements.duration_table,
      max_daily_iv_intake_vs_rda: g.trace_elements.max_daily_iv_intake_vs_rda,
      note: g.trace_elements.note,
    },
  }, "micronutrients");
});

// ── Carbohydrate delivery and glycaemic targets ─────────────────────────────

export const computeBurnGlycemicTargets = guard((inp, ref) => {
  const r = readAll(inp, { weight_kg: { min: 0, minExclusive: true }, total_energy_kcal_per_day: { min: 0, minExclusive: true } });
  if (r.error) return fail(r.error);
  const { weight_kg, total_energy_kcal_per_day } = r.values;
  const t = need(ref, "glycemic", "targets");
  const maxCarb = weight_kg !== undefined ? t.max_rate_mg_per_kg_per_min * weight_kg * (t.minutes_per_day / 1000) : undefined;
  const kcalRange = total_energy_kcal_per_day !== undefined
    ? { low: Math.round(total_energy_kcal_per_day * (t.percent_energy_low / 100)), high: Math.round(total_energy_kcal_per_day * (t.percent_energy_high / 100)) }
    : undefined;
  return finish(ref, {
    carbohydrate_delivery: {
      percent_of_total_energy: { low: t.percent_energy_low, high: t.percent_energy_high },
      max_rate_mg_per_kg_per_min: t.max_rate_mg_per_kg_per_min,
      max_g_per_day: maxCarb !== undefined ? Math.round(maxCarb) : undefined,
      standard_adult_reference_g_per_kg_per_day: t.standard_adult_g_per_day,
      kcal_per_day_range: kcalRange,
      note: t.carbohydrate_note,
    },
    blood_glucose_target: {
      mmol_per_l: { low: t.glucose_mmol_per_l_low, high: t.glucose_mmol_per_l_high },
      mg_per_dl_equivalent: { low: t.glucose_mg_per_dl_low, high: t.glucose_mg_per_dl_high },
      method: t.glucose_method,
      note: t.glucose_note,
    },
  }, "glycemic");
});

// ── Pediatric maintenance fluid (Holliday-Segar) ────────────────────────────

export const computeMaintenanceFluid = guard((inp, ref) => {
  const r = readAll(inp, { weight_kg: { required: true, min: 0, minExclusive: true } });
  if (r.error) return fail(r.error);
  const { weight_kg } = r.values;
  const tier = needBand(ref, "holliday_segar", weight_kg, (x) => x.item_key.startsWith("tier_")).value;
  const dailyMl = tier.base_ml + tier.ml_per_kg * (weight_kg - tier.over_kg);
  return finish(ref, {
    daily_maintenance_ml: Math.round(dailyMl),
    hourly_rate_ml_per_hr: Math.round((dailyMl / 24) * 10) / 10,
    breakdown: tier.breakdown.replace("{kg}", String(weight_kg)).replace("{over}", String(weight_kg - tier.over_kg)),
    note: need(ref, "holliday_segar", "note").text,
  }, "maintenance_fluid", "disclaimer_pediatric");
});

// ── Indirect calorimetry (modified Weir) ────────────────────────────────────

export const computeIndirectCalorimetry = guard((inp, ref) => {
  const w = need(ref, "indirect_calorimetry", "weir");
  const af = need(ref, "indirect_calorimetry", "activity_factor");
  const dv = need(ref, "indirect_calorimetry", "daytime_variability");
  const r = readAll(inp, {
    vo2_ml_per_min: { required: true, min: 0, minExclusive: true },
    vco2_ml_per_min: { required: true, min: 0, minExclusive: true },
    daytime_variability_percent: { min: dv.min_percent, max: dv.max_percent },
    tbsa_burned_percent: { min: 0, max: 100 },
  });
  if (r.error) return fail(r.error);
  const { vo2_ml_per_min, vco2_ml_per_min, daytime_variability_percent, tbsa_burned_percent } = r.values;
  const ree = w.multiplier * (w.vo2_coef * vo2_ml_per_min + w.vco2_coef * vco2_ml_per_min);

  const result = { measured_ree_kcal_per_day: Math.round(ree), formula: w.formula_text };
  if (readBool(inp.apply_activity_factor)) {
    result.total_energy_expenditure_kcal_per_day = Math.round(ree * af.factor);
    result.activity_factor_note = af.note;
  }
  if (daytime_variability_percent !== undefined) {
    result.daytime_adjusted_ree_kcal_per_day = Math.round(ree * (1 + daytime_variability_percent / 100));
  }
  const tbsaContext = tbsa_burned_percent !== undefined
    ? needBand(ref, "indirect_calorimetry", tbsa_burned_percent, (x) => x.item_key.startsWith("tbsa_context_")).value.text
    : undefined;
  return finish(ref, { ...result, tbsa_context: tbsaContext }, "indirect_calorimetry", "disclaimer_pediatric");
});

// ── Pediatric predictive equations side by side ─────────────────────────────

export const computePediatricEquations = guard((inp, ref) => {
  const r = readAll(inp, {
    age_years: { required: true, min: 0 },
    weight_kg: { required: true, min: 0, minExclusive: true },
    tbsa_burned_percent: { min: 0, max: 100 },
  });
  if (r.error) return fail(r.error);
  if (inp.sex !== "male" && inp.sex !== "female") return fail("'sex' must be 'male' or 'female'");
  const { age_years, weight_kg, tbsa_burned_percent } = r.values;
  const sex = inp.sex;
  const results = [];
  const skipped = [];

  if (tbsa_burned_percent === undefined) {
    skipped.push("Curreri Junior (needs tbsa_burned_percent)", "Galveston (needs tbsa_burned_percent)", "Mayes (needs tbsa_burned_percent)");
  } else {
    const cj = band(ref, "curreri_junior", age_years);
    if (cj) {
      const rda = cj.value.rda_kcal_per_kg * weight_kg;
      const k = cj.value.kcal_per_percent_tbsa;
      results.push({ equation: "Curreri Junior", age_band: cj.value.age_band, kcal_per_day: Math.round(rda + k * tbsa_burned_percent), formula: `RDA(${rda.toFixed(0)}) + (${k} x %TBSA burned)` });
    } else {
      skipped.push("Curreri Junior (age >15y, outside source's RDA table)");
    }

    const g = need(ref, "galveston", "bsa_formula");
    const bsa = (g.weight_coef * weight_kg + g.constant) / (g.weight_denominator_constant + weight_kg);
    const burnedBsa = bsa * (tbsa_burned_percent / 100);
    const gb = needBand(ref, "galveston", age_years, (x) => x.item_key !== "bsa_formula").value;
    results.push({
      equation: "Galveston",
      age_band: gb.age_band,
      kcal_per_day: Math.round(gb.bsa_kcal_per_m2 * bsa + gb.burned_bsa_kcal_per_m2 * burnedBsa),
      formula: `(${gb.bsa_kcal_per_m2} x BSA[${bsa.toFixed(2)}m2]) + (${gb.burned_bsa_kcal_per_m2} x burned BSA[${burnedBsa.toFixed(2)}m2])`,
    });

    const mb = band(ref, "mayes", age_years);
    if (mb) {
      const m = mb.value;
      results.push({ equation: "Mayes", age_band: m.age_band, kcal_per_day: Math.round(m.constant + m.weight * weight_kg + m.tbsa * tbsa_burned_percent), formula: `${m.constant} + (${m.weight} x weight_kg) + (${m.tbsa} x %TBSA burned)` });
    } else {
      skipped.push("Mayes (age >10y, outside source's table)");
    }
  }

  for (const [topic, label] of [["schofield_weight_only", "Schofield (weight-only)"], ["who_weight_only", "WHO"]]) {
    const row = band(ref, topic, age_years, (x) => x.value.sex === sex);
    if (row) results.push({ equation: label, age_band: row.value.age_band, kcal_per_day: Math.round(row.value.slope * weight_kg + row.value.intercept), formula: row.value.formula });
  }

  return finish(ref, {
    equations: results,
    skipped_or_out_of_range: skipped,
    warning: need(ref, "pediatric_equations", "warning").text,
  }, "pediatric_equations", "disclaimer_pediatric");
});

// ── Hypermetabolism pharmacology ────────────────────────────────────────────

export const computeBurnPharmacology = guard((inp, ref) => {
  const r = readAll(inp, { weight_kg: { min: 0, minExclusive: true } });
  if (r.error) return fail(r.error);
  const { weight_kg } = r.values;
  const scale = (perKg) => (weight_kg ? Math.round(perKg * weight_kg * 100) / 100 : undefined);
  const out = {};
  for (const row of topicRows(ref, "pharmacology")) {
    const { output_key, fields, scaling } = row.value;
    const obj = {};
    for (const [k, v] of Object.entries(fields)) {
      obj[k] = v;
      if (scaling && scaling.after === k) {
        obj[scaling.field] = scaling.per_kg_low !== undefined
          ? (weight_kg ? { low: scale(scaling.per_kg_low), high: scale(scaling.per_kg_high) } : undefined)
          : scale(scaling.per_kg);
      }
    }
    out[output_key] = obj;
  }
  if (!Object.keys(out).length) throw new RefError("burns/pharmacology has no rows in clinical_reference_values.");
  return finish(ref, out, "pharmacology", "disclaimer_pediatric");
});

// ── GET /burns/reference ─────────────────────────────────────────────────────

export function burnReferenceCatalog(ref, section) {
  const topics = [...ref.byTopic.keys()].sort();
  if (section !== undefined && section !== null && section !== "") {
    if (!ref.byTopic.has(section)) return fail(`Unknown section '${section}'. Sections: ${topics.join(", ")}`);
    return { ok: true, data: { section, rows: ref.byTopic.get(section).map(publicRow) } };
  }
  return { ok: true, data: { condition: CONDITION, sections: topics, note: "GET /burns/reference?section=<name> returns the rows of one section. Rows live in clinical_reference_values and can be edited in Supabase.", counts: Object.fromEntries(topics.map((t) => [t, ref.byTopic.get(t).length])) } };
}

const publicRow = (r) => ({ item_key: r.item_key, band_min: r.band_min, band_max: r.band_max, min_inclusive: r.min_inclusive, max_inclusive: r.max_inclusive, value: r.value, unit: r.unit ?? null, source: r.source, notes: r.notes ?? null });

// ── loading from the table ───────────────────────────────────────────────────

let cache = { at: 0, ref: null };
export const clearBurnReferenceCache = () => { cache = { at: 0, ref: null }; };

/**
 * Loads the burns rows (cached per Worker instance for five minutes, so an edit in Supabase shows up within that time).
 * If the table cannot be read but a cached copy exists, the cached copy is used. There is no built-in fallback data:
 * when nothing can be read the answer is a 503 that says what to run.
 */
export async function loadBurnReference(db, { now = Date.now() } = {}) {
  if (cache.ref && now - cache.at < REF_TTL_MS) return { ok: true, ref: cache.ref };
  const res = await db.select("clinical_reference_values", { filters: { condition: `eq.${CONDITION}`, active: "eq.true" }, limit: 1000, order: "topic.asc,sort_order.asc" });
  if (!res.ok || !Array.isArray(res.body)) {
    if (cache.ref) return { ok: true, ref: cache.ref, stale: true };
    return fail("Could not read clinical_reference_values. Run sql/039_add_clinical_reference_values.sql in Supabase if the table does not exist yet.", 503);
  }
  if (!res.body.length) return fail("clinical_reference_values has no burns rows. Run sql/039_add_clinical_reference_values.sql in Supabase to seed them.", 503);
  const ref = indexReference(res.body);
  cache = { at: now, ref };
  return { ok: true, ref };
}
