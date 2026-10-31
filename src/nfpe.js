// Nutrition-focused physical examination (NFPE) reference and interpretation
//   POST /nfpe/interpret   site gradings, Academy/ASPEN characteristics and observed findings -> descriptors, malnutrition criteria count,
//                          and the possible nutrition etiologies behind the findings (with the nonnutritional causes to rule out)
//   GET  /nfpe/sites       Part 1: how to examine and grade each fat, muscle and fluid site          [?domain=fat|muscle|fluid]
//   GET  /nfpe/findings    Part 3: abnormal findings by body system with possible etiologies          [?system=&q=&etiology=]
//   GET  /nfpe/systems     Part 3: the normal findings for each system
//   GET  /nfpe/aspen       Part 2: the six Academy/ASPEN characteristics for acute, chronic and social/environmental malnutrition [?context=]
//   GET  /nfpe/reference   the stored rows
//
// Reads clinical_reference_values, condition 'nfpe' (sql/048, Krause's Food & the Nutrition Care Process 16th ed., Appendix 11). The Worker loads the rows
// in index.js and passes them in as `ref`. Nothing is stored and nothing is diagnosed:
//  - a physical finding is a clue. The source lists nutrition etiologies as possibilities and names nonnutritional causes that must be excluded.
//  - ASPEN: a minimum of two of the six characteristics is needed for a diagnosis of severe or non-severe malnutrition. Serum proteins are not criteria.
//  - the severity of a fat, muscle or fluid finding is the examiner's judgement; the API maps the grade to the printed descriptor and to the ASPEN column.

export const CONDITION = "nfpe";
const REF_TTL_MS = 5 * 60 * 1000;
export const SOURCE = "Krause's Food & the Nutrition Care Process, 16th ed., Appendix 11 Nutrition-Focused Physical Assessment (M. D. Litchford), pp. 1067-1075; Part 2 adapted from the Academy/ASPEN consensus statement (White et al., JPEN 2012). Rows live in clinical_reference_values.";
const CONTEXTS = { acute: "acute illness or injury", chronic: "chronic illness", social: "social or environmental circumstances" };
const CONTEXT_ALIAS = { acute: "acute", "acute illness": "acute", injury: "acute", chronic: "chronic", "chronic illness": "chronic", social: "social", environmental: "social", "social or environmental": "social", "social/environmental": "social" };
const GRADE_ALIAS = { normal: "well_nourished", none: "well_nourished", well_nourished: "well_nourished", wellnourished: "well_nourished", mild: "mild_moderate", moderate: "mild_moderate", mild_moderate: "mild_moderate", "mild-moderate": "mild_moderate", severe: "severe" };
const MAX_ITEMS = 60;

const present = (v) => v !== undefined && v !== null && v !== "";
const fail = (error, status = 400) => ({ ok: false, error, status });
const isObj = (x) => x && typeof x === "object" && !Array.isArray(x);
const num = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// ── loading ──────────────────────────────────────────────────────────────────

export function indexNfpe(rows) {
  const ref = { sites: [], aspen: {}, systems: [], findings: [], meta: null, procedure: null };
  for (const r of rows) {
    if (r.condition !== CONDITION || r.active === false) continue;
    const row = { key: r.item_key, topic: r.topic, value: r.value ?? {}, source: r.source, notes: r.notes, order: r.sort_order ?? 0 };
    if (r.topic === "meta" && r.item_key === "disclaimer") ref.meta = row.value.text ?? null;
    else if (r.topic === "sites") (r.item_key === "procedure_notes" ? (ref.procedure = row.value.text ?? null) : ref.sites.push(row));
    else if (r.topic === "aspen") ref.aspen[r.item_key] = row;
    else if (r.topic === "systems") ref.systems.push(row);
    else if (r.topic === "findings") ref.findings.push(row);
  }
  for (const k of ["sites", "systems", "findings"]) ref[k].sort((a, b) => a.order - b.order);
  // Findings store only their system key; the label and the system's normal findings come from the systems rows.
  const sys = new Map(ref.systems.map((s) => [s.key, s.value]));
  for (const f of ref.findings) {
    const sv = sys.get(f.value.system);
    f.value = { ...f.value, system_label: f.value.system_label ?? sv?.label ?? f.value.system, normal_findings: f.value.normal_findings ?? sv?.normal_findings ?? null };
  }
  return ref;
}

let cache = { at: 0, ref: null };
export const clearNfpeReferenceCache = () => { cache = { at: 0, ref: null }; };

/** Loads the NFPE rows (cached per Worker instance for five minutes). */
export async function loadNfpeReference(db, { now = Date.now() } = {}) {
  if (cache.ref && now - cache.at < REF_TTL_MS) return { ok: true, ref: cache.ref };
  const res = await db.select("clinical_reference_values", { filters: { condition: `eq.${CONDITION}`, active: "eq.true" }, limit: 1000, order: "topic.asc,sort_order.asc" });
  if (!res.ok || !Array.isArray(res.body)) {
    if (cache.ref) return { ok: true, ref: cache.ref, stale: true };
    return fail("Could not read clinical_reference_values. Run sql/039 and sql/048 in Supabase if the table or the NFPE rows do not exist yet.", 503);
  }
  const ref = indexNfpe(res.body);
  if (!ref.findings.length && !ref.sites.length) return fail("clinical_reference_values has no NFPE rows. Run sql/048 in Supabase to seed them.", 503);
  cache = { at: now, ref };
  return { ok: true, ref };
}

// ── helpers ──────────────────────────────────────────────────────────────────

const parseContext = (v) => {
  if (!present(v)) return { ok: true, value: null };
  const k = CONTEXT_ALIAS[String(v).toLowerCase().trim()];
  return k ? { ok: true, value: k } : fail(`'context' must be acute, chronic or social (got '${String(v).slice(0, 40)}')`);
};
const publicSite = (s) => ({ key: s.key, ...s.value, source: s.source });
const publicFinding = (f) => ({ key: f.key, system: f.value.system, system_label: f.value.system_label, abnormal_finding: f.value.abnormal_finding, nutrition_etiologies: f.value.nutrition_etiologies, nonnutritional_etiologies: f.value.nonnutritional_etiologies, normal_findings: f.value.normal_findings, source: f.source });
const STOP = new Set(["the", "and", "of", "in", "or", "with", "to", "a", "an", "on", "by", "for", "is", "are", "see", "part"]);
const tokens = (s) => norm(s).split(" ").filter((t) => t.length > 2 && !STOP.has(t));

/** Best matching finding for free text, optionally inside one system. */
function matchFinding(ref, text, system) {
  const q = tokens(text);
  if (!q.length) return null;
  let best = null;
  for (const f of ref.findings) {
    if (system && f.value.system !== system) continue;
    const hay = new Set(tokens(`${f.value.abnormal_finding} ${f.value.system_label}`));
    const hit = q.filter((t) => hay.has(t) || [...hay].some((h) => h.length > 4 && (h.startsWith(t) || t.startsWith(h)))).length;
    const score = hit / q.length;
    if (score > (best?.score ?? 0)) best = { f, score };
  }
  return best && best.score >= 0.5 ? best : null;
}

// ── GET handlers ─────────────────────────────────────────────────────────────

export function nfpeSites(q = {}, ref) {
  const domain = present(q.domain) ? String(q.domain).toLowerCase() : null;
  if (domain && !["fat", "muscle", "fluid"].includes(domain)) return fail("'domain' must be fat, muscle or fluid");
  const list = ref.sites.filter((s) => !domain || s.value.domain === domain).map(publicSite);
  return { ok: true, data: { count: list.length, sites: list, procedure: ref.procedure, grades: "well_nourished | mild_moderate | severe (normal, mild and moderate are accepted as aliases)", source: SOURCE } };
}

export function nfpeSystems(q = {}, ref) {
  return { ok: true, data: { count: ref.systems.length, systems: ref.systems.map((s) => ({ system: s.key, label: s.value.label, normal_findings: s.value.normal_findings })), source: SOURCE } };
}

export function nfpeFindings(q = {}, ref) {
  const system = present(q.system) ? String(q.system).toLowerCase() : null;
  if (system && !ref.systems.some((s) => s.key === system)) return fail(`Unknown system '${system.slice(0, 40)}'. Systems: ${ref.systems.map((s) => s.key).join(", ")}`);
  const text = present(q.q) ? tokens(q.q) : null;
  const etio = present(q.etiology) ? norm(q.etiology) : null;
  const list = ref.findings.filter((f) => {
    if (system && f.value.system !== system) return false;
    if (text && !text.every((t) => norm(`${f.value.abnormal_finding} ${f.value.system_label}`).includes(t))) return false;
    if (etio && !f.value.nutrition_etiologies.some((e) => norm(e).includes(etio))) return false;
    return true;
  }).map(publicFinding);
  return { ok: true, data: { count: list.length, findings: list, filters: { system, q: q.q ?? null, etiology: q.etiology ?? null }, caution: ref.meta, source: SOURCE } };
}

export function nfpeAspen(q = {}, ref) {
  const c = parseContext(q.context);
  if (!c.ok) return c;
  const out = {};
  for (const [k, r] of Object.entries(ref.aspen)) {
    if (k === "rule") continue;
    const v = r.value;
    out[k] = { characteristic: v.characteristic, note: v.note, contexts: c.value ? { [c.value]: v.contexts?.[c.value] } : v.contexts, source_note: r.notes };
  }
  return { ok: true, data: { context: c.value ? CONTEXTS[c.value] : "all", characteristics: out, rule: ref.aspen.rule?.value ?? null, source: SOURCE } };
}

export function nfpeReferenceCatalog(ref) {
  const sections = { meta: ref.meta ? 1 : 0, sites: ref.sites.length + (ref.procedure ? 1 : 0), aspen: Object.keys(ref.aspen).length, systems: ref.systems.length, findings: ref.findings.length };
  return { ok: true, data: { condition: CONDITION, rows: Object.values(sections).reduce((a, b) => a + b, 0), sections, disclaimer: ref.meta, note: "GET /nfpe/sites, /nfpe/findings, /nfpe/systems and /nfpe/aspen return the rows. Rows live in clinical_reference_values and can be edited in Supabase.", source: SOURCE } };
}

// ── ASPEN characteristics ────────────────────────────────────────────────────

function energyClass(rule, pct, days) {
  const lt = (b, p) => (b.pct_lt !== undefined ? p < b.pct_lt : p <= b.pct_lte);
  const dur = (b, d) => (b.days_gt !== undefined ? d > b.days_gt : d >= b.days_gte);
  if (lt(rule.severe, pct) && dur(rule.severe, days)) return "severe";
  if (lt(rule.non_severe, pct) && dur(rule.non_severe, days)) return "non_severe";
  return "none";
}

function weightClass(rule, pct, days) {
  // A band applies when the loss happened within its time. Severe: loss above the band's percentage. Non-severe: loss at or above it.
  const sev = rule.severe.find((b) => days <= b.days && pct > b.pct);
  if (sev) return { cls: "severe", matched: sev.text };
  const non = rule.non_severe.find((b) => days <= b.days && pct >= b.pct);
  return non ? { cls: "non_severe", matched: non.text } : { cls: "none", matched: null };
}

const GRADE_RANK = { none: 0, mild: 1, moderate: 2, severe: 3 };
function physicalClass(rule, grade) {
  if (grade === "none") return "none";
  if (grade === "mild_moderate") return rule.severe_grades.includes("moderate") ? "unresolved" : "non_severe";
  if (rule.severe_grades.includes(grade)) return "severe";
  return "non_severe";
}

function assessAspen(ref, context, a, siteSummary) {
  const A = ref.aspen;
  if (!A.energy_intake || !A.weight_loss) return fail("The ASPEN rows are not loaded. Run sql/048 in Supabase.", 503);
  const rows = [];
  const notes = [];
  const note = (t) => notes.push(t);
  // energy intake
  if (present(a.energy_intake_pct) || present(a.energy_intake_days)) {
    const pct = num(a.energy_intake_pct), days = num(a.energy_intake_days);
    if (!Number.isFinite(pct) || pct < 0 || pct > 300 || !Number.isFinite(days) || days < 0) return fail("Energy intake needs energy_intake_pct (% of estimated requirement, 0-300) and energy_intake_days (how long)");
    const rule = A.energy_intake.value.contexts[context];
    const cls = energyClass(rule, pct, days);
    rows.push({ characteristic: "energy_intake", classification: cls, observed: `${pct}% of estimated requirement for ${days} days`, criteria: { non_severe: rule.non_severe.text, severe: rule.severe.text } });
  }
  // weight loss
  if (present(a.weight_loss_pct) || present(a.weight_loss_days)) {
    const pct = num(a.weight_loss_pct), days = num(a.weight_loss_days);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100 || !Number.isFinite(days) || days <= 0) return fail("Weight loss needs weight_loss_pct (% of usual weight lost, 0-100) and weight_loss_days (over how many days)");
    const rule = A.weight_loss.value.contexts[context];
    const r = weightClass(rule, pct, days);
    rows.push({ characteristic: "weight_loss", classification: r.cls, observed: `${pct}% of usual weight lost over ${days} days`, matched_band: r.matched, criteria: { non_severe: rule.non_severe.map((b) => b.text), severe: rule.severe.map((b) => b.text) } });
    note("Weight loss is judged against usual weight; allow for dehydration or fluid retention, which can hide or exaggerate loss.");
  }
  // body fat, muscle, fluid
  const phys = [["body_fat", "body_fat", "fat"], ["muscle_mass", "muscle_mass", "muscle"], ["fluid_accumulation", "fluid_accumulation", "fluid"]];
  for (const [key, field, domain] of phys) {
    let grade = present(a[field]) ? String(a[field]).toLowerCase().trim() : null;
    let from = "supplied";
    if (!grade && siteSummary[domain]) { grade = siteSummary[domain] === "severe" ? "severe" : siteSummary[domain] === "mild_moderate" ? "mild_moderate" : "none"; from = "worst site grade from 'sites'"; }
    if (!grade) continue;
    if (!["none", "mild", "moderate", "severe", "mild_moderate"].includes(grade)) return fail(`'${field}' must be none, mild, moderate or severe`);
    const rule = A[key].value.contexts[context];
    const cls = physicalClass(rule, grade);
    const row = { characteristic: key, classification: cls === "unresolved" ? "non_severe" : cls, observed: `${grade.replace("_", "-")} (${from})`, criteria: { non_severe: rule.non_severe, severe: rule.severe } };
    if (cls === "unresolved") { row.note = `In ${CONTEXTS[context]} a moderate grade counts as severe and a mild grade as non-severe. Send 'mild' or 'moderate' to settle it; counted as non-severe until then.`; }
    rows.push(row);
  }
  // grip strength
  if (present(a.grip_strength_reduced)) {
    const reduced = a.grip_strength_reduced === true || String(a.grip_strength_reduced).toLowerCase() === "true";
    rows.push({ characteristic: "grip_strength", classification: reduced ? "severe" : "none", observed: reduced ? "measurably reduced against the device's normative standards" : "not reduced", criteria: { severe: "Measurably reduced", non_severe: "N/A" } });
  }
  const severe = rows.filter((r) => r.classification === "severe").length;
  const atLeastNon = rows.filter((r) => r.classification !== "none").length;
  let status, summary;
  if (severe >= 2) { status = "severe_malnutrition_criteria_met"; summary = `${severe} characteristics meet the severe criteria for malnutrition in the context of ${CONTEXTS[context]} (minimum 2).`; }
  else if (atLeastNon >= 2) { status = "non_severe_malnutrition_criteria_met"; summary = `${atLeastNon} characteristics meet at least the non-severe (moderate) criteria in the context of ${CONTEXTS[context]} (minimum 2).`; }
  else if (rows.length < 2) { status = "insufficient_data"; summary = `Only ${rows.length} of the 6 characteristics supplied. At least 2 positive characteristics are needed, so send more.`; }
  else { status = "criteria_not_met"; summary = `Fewer than 2 characteristics meet the criteria for malnutrition in the context of ${CONTEXTS[context]}. This does not exclude risk: reassess and consider other tools.`; }
  if (severe === 1 && atLeastNon >= 2) note("One severe and one or more non-severe characteristics: the severe threshold (2 severe) is not reached, so the result is non-severe.");
  const notAssessed = ["energy_intake", "weight_loss", "body_fat", "muscle_mass", "fluid_accumulation", "grip_strength"].filter((k) => !rows.some((r) => r.characteristic === k));
  return { ok: true, value: { context: CONTEXTS[context], status, summary, characteristics_positive: atLeastNon, characteristics_severe: severe, minimum_required: 2, characteristics: rows, not_assessed: notAssessed, notes } };
}

// ── POST /nfpe/interpret ─────────────────────────────────────────────────────

export function nfpeInterpret(body, ref) {
  if (!isObj(body)) return fail("Send a JSON object");
  const { sites, findings, aspen } = body;
  if (!present(sites) && !present(findings) && !present(aspen)) return fail("Send at least one of: sites [{site, grade}], findings [{key | system + text}], aspen {context, energy_intake_pct, energy_intake_days, weight_loss_pct, weight_loss_days, body_fat, muscle_mass, fluid_accumulation, grip_strength_reduced}");
  const ctxP = parseContext(body.context ?? aspen?.context);
  if (!ctxP.ok) return ctxP;
  const data = { disclaimer: ref.meta, source: SOURCE };

  // sites
  const siteSummary = {};
  if (present(sites)) {
    if (!Array.isArray(sites) || !sites.length || sites.length > MAX_ITEMS) return fail(`'sites' must be a list of 1 to ${MAX_ITEMS} items {site, grade}`);
    const out = [];
    for (const [i, s] of sites.entries()) {
      if (!isObj(s) || !present(s.site) || !present(s.grade)) return fail(`sites[${i}] needs site and grade`);
      const key = norm(s.site).replace(/ /g, "_");
      const def = ref.sites.find((x) => x.key === key);
      if (!def) return fail(`sites[${i}]: unknown site '${String(s.site).slice(0, 40)}'. Sites: ${ref.sites.map((x) => x.key).join(", ")}`);
      const grade = GRADE_ALIAS[String(s.grade).toLowerCase().trim().replace(/ /g, "_")];
      if (!grade) return fail(`sites[${i}]: grade must be well_nourished, mild_moderate or severe`);
      const v = def.value;
      const rank = { well_nourished: 0, mild_moderate: 1, severe: 2 };
      if (rank[grade] > (rank[siteSummary[v.domain]] ?? -1)) siteSummary[v.domain] = grade;
      else if (!(v.domain in siteSummary)) siteSummary[v.domain] = grade;
      out.push({ site: def.key, label: v.label, domain: v.domain, grade, printed_descriptor: grade === "severe" ? v.severe : grade === "mild_moderate" ? v.mild_moderate : v.well_nourished, technique: v.tip, malnutrition_indicator: grade !== "well_nourished", note: grade === "mild_moderate" && s.grade && ["mild", "moderate"].includes(String(s.grade).toLowerCase()) ? "The chart groups mild and moderate in one column." : undefined });
    }
    const flagged = out.filter((x) => x.malnutrition_indicator);
    data.sites = { assessed: out.length, flagged: flagged.length, by_domain: siteSummary, results: out, note: "Lower-body sites (patella, thigh, calf) are less sensitive to change. Edema can mask fat and muscle loss; rule out other causes of edema." };
  }

  // findings
  if (present(findings)) {
    if (!Array.isArray(findings) || !findings.length || findings.length > MAX_ITEMS) return fail(`'findings' must be a list of 1 to ${MAX_ITEMS} items {key} or {system, text}`);
    const matched = [], unmatched = [];
    for (const [i, f] of findings.entries()) {
      const item = typeof f === "string" ? { text: f } : f;
      if (!isObj(item) || (!present(item.key) && !present(item.text))) return fail(`findings[${i}] needs key, or text (with optional system)`);
      const system = present(item.system) ? String(item.system).toLowerCase() : null;
      if (system && !ref.systems.some((s) => s.key === system)) return fail(`findings[${i}]: unknown system '${system.slice(0, 40)}'. GET /nfpe/systems lists them.`);
      let hit = null;
      if (present(item.key)) {
        const row = ref.findings.find((x) => x.key === String(item.key));
        if (!row) return fail(`findings[${i}]: unknown key '${String(item.key).slice(0, 60)}'. GET /nfpe/findings lists the keys.`);
        hit = { f: row, score: 1 };
      } else hit = matchFinding(ref, item.text, system);
      if (!hit) { unmatched.push({ input: item.text ?? item.key, system, reason: "no finding in the chart matches closely; use GET /nfpe/findings?q= to search" }); continue; }
      matched.push({ input: item.text ?? item.key, match_confidence: Number(hit.score.toFixed(2)), ...publicFinding(hit.f) });
    }
    const tally = new Map(), nonnut = new Set();
    for (const m of matched) {
      for (const e of m.nutrition_etiologies) tally.set(e, (tally.get(e) ?? 0) + 1);
      for (const e of m.nonnutritional_etiologies) nonnut.add(e);
    }
    const ranked = [...tally.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([etiology, supporting_findings]) => ({ etiology, supporting_findings }));
    data.findings = {
      matched: matched.length, unmatched,
      results: matched,
      possible_nutrition_etiologies: ranked,
      nonnutritional_causes_to_exclude: [...nonnut].sort(),
      note: "Etiologies are possibilities from the chart, ranked by how many of the entered findings point to them. Confirm with intake, anthropometry and biochemistry, and rule out the nonnutritional causes before attributing a finding to a deficiency.",
    };
  }

  // aspen
  if (present(aspen) || ctxP.value) {
    if (present(aspen) && !isObj(aspen)) return fail("'aspen' must be an object");
    if (!ctxP.value) return fail("Send 'context' (acute, chronic or social) to apply the Academy/ASPEN characteristics");
    const r = assessAspen(ref, ctxP.value, isObj(aspen) ? aspen : {}, siteSummary);
    if (!r.ok) return r;
    data.aspen = r.value;
  }
  data.next_step = "Record findings as NCP nutrition assessment (physical findings domain) and use them with intake, anthropometry and biochemistry for the nutrition diagnosis (PES statement). Educational aid, not a diagnosis.";
  return { ok: true, data };
}

export const NFPE_GET = { sites: nfpeSites, systems: nfpeSystems, findings: nfpeFindings, aspen: nfpeAspen };
export const NFPE_POST = { interpret: nfpeInterpret };
