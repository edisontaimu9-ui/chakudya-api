// Nutrition diagnosis (NCP step 2) rules shared by the care plan: pure, no I/O.
//
// What this module guarantees about a generated PES statement:
//   1. Etiology ("related to") is never filled in from the patient's medical condition. A condition is context. It becomes
//      part of an etiology only when the caller links it explicitly (clinical.etiologies). Otherwise the etiology is the
//      clinician's own input, a reported symptom that plausibly limits intake (marked provisional), or "not stated".
//   2. Every sign ("as evidenced by") is a finding the caller supplied or a value computed from supplied data. Each carries
//      its source and basis, and is either CONFIRMED (measured, or computed from measured data) or PROVISIONAL (it leans on
//      an estimate or a single self-reported value). Provisional signs are never presented as confirmed.
//   3. Each code is checked against the configured NCP terminology edition (the ncp_diagnosis_terms rows the route passes
//      in). Unknown codes, other editions and missing "(specify)" text are dropped with a stated reason, not guessed.
//   4. Duplicate and redundant diagnoses are merged or suppressed, and the reason is reported.

export const NCP_DEFAULT_EDITION = "2006";
export const TERM_CODE_RE = /^N[ICB]-\d{1,2}\.\d{1,2}$/i;

/** The edition the Worker validates against: env.NCP_TERMINOLOGY_VERSION, else the 2006 edition the table is loaded with. */
export function configuredEdition(env) {
  const v = typeof env?.NCP_TERMINOLOGY_VERSION === "string" ? env.NCP_TERMINOLOGY_VERSION.trim() : "";
  return v || NCP_DEFAULT_EDITION;
}

/** A row without an edition is the table's default (2006). */
export const rowEdition = (row) => (typeof row?.edition === "string" && row.edition.trim() ? row.edition.trim() : NCP_DEFAULT_EDITION);

const norm = (s) => String(s).toLowerCase().replace(/\s+/g, " ").trim();

// ── Etiology input (clinical.etiologies) ─────────────────────────────────

const ETIOLOGY_STATUS = ["confirmed", "suspected"];

/**
 * Validates clinical.etiologies: [{ diagnosis: "NC-3.2" | ["NC-3.2", ...], text, status?: confirmed|suspected, basis?, condition? }].
 * `condition`, when given, must be one of clinical.conditions: it is how a medical condition is deliberately linked as a cause.
 * Returns { ok, data } or { ok: false, error }.
 */
export function parseEtiologies(raw, conditions = []) {
  if (raw === undefined) return { ok: true, data: [] };
  if (!Array.isArray(raw) || raw.length > 20) return { ok: false, error: "'clinical.etiologies' must be a list of up to 20 {diagnosis, text, status?, basis?, condition?}" };
  const out = [];
  for (const [i, e] of raw.entries()) {
    const at = `clinical.etiologies[${i}]`;
    if (!e || typeof e !== "object" || Array.isArray(e)) return { ok: false, error: `'${at}' must be an object {diagnosis, text, status?, basis?, condition?}` };
    const codes = (Array.isArray(e.diagnosis) ? e.diagnosis : [e.diagnosis]).map((c) => (typeof c === "string" ? c.trim().toUpperCase() : c));
    if (!codes.length || codes.length > 10 || codes.some((c) => typeof c !== "string" || !TERM_CODE_RE.test(c))) return { ok: false, error: `'${at}.diagnosis' must be an NCP code such as NC-3.2 (or a list of them): an etiology is always tied to the diagnosis it explains` };
    const text = typeof e.text === "string" ? e.text.trim().slice(0, 120) : "";
    if (!text) return { ok: false, error: `'${at}.text' is required (the "related to" wording)` };
    const status = e.status === undefined ? "suspected" : String(e.status).toLowerCase();
    if (!ETIOLOGY_STATUS.includes(status)) return { ok: false, error: `'${at}.status' must be one of: ${ETIOLOGY_STATUS.join(", ")}` };
    let condition = null;
    if (e.condition !== undefined) {
      const c = typeof e.condition === "string" ? e.condition.trim() : "";
      const hit = conditions.find((x) => norm(x) === norm(c));
      if (!hit) return { ok: false, error: `'${at}.condition' must match one of clinical.conditions` };
      condition = hit;
    }
    const basis = typeof e.basis === "string" && e.basis.trim() ? e.basis.trim().slice(0, 160) : null;
    out.push({ codes: [...new Set(codes)], text, status, basis, condition });
  }
  return { ok: true, data: out };
}

const INTAKE_ETIOLOGY_CODES = new Set(["NI-1.4", "NI-52.1"]);
// Appetite is deliberately not here: "poor appetite" is a sign of low intake (it is cited as evidence), so using it as the cause too would be circular.
const INTAKE_LIMITING_SYMPTOMS = /nausea|vomit|dysphag|swallow|mouth|diarrh|pain|taste|full quickly|early satiety|constipat/i;

export const NO_ETIOLOGY_TEXT = "cause not stated (to be confirmed by the dietitian)";

/**
 * The "related to" part for one diagnosis. Order of trust: clinician-confirmed, clinician-suspected, reported symptoms that limit
 * intake (intake diagnoses only, provisional), then not established. The medical condition is never used on its own.
 */
export function resolveEtiology(code, { etiologies = [], symptoms = [], conditions = [] } = {}) {
  const mine = etiologies.filter((e) => e.codes.includes(code));
  const confirmed = mine.filter((e) => e.status === "confirmed");
  const suspected = mine.filter((e) => e.status === "suspected");
  const link = (list) => [...new Set(list.map((e) => e.condition).filter(Boolean))];
  if (confirmed.length) {
    const text = confirmed.map((e) => e.text).join("; ") + (suspected.length ? `; possibly ${suspected.map((e) => e.text).join("; ")}` : "");
    return { status: "confirmed", text, source: "clinician (clinical.etiologies)", basis: confirmed.map((e) => e.basis).filter(Boolean), linked_conditions: link(confirmed), pending: suspected.map((e) => e.text) };
  }
  if (suspected.length) {
    return { status: "provisional", text: `${suspected.map((e) => e.text).join("; ")} (suspected, to be confirmed)`, source: "clinician (clinical.etiologies)", basis: suspected.map((e) => e.basis).filter(Boolean), linked_conditions: link(suspected), pending: [] };
  }
  if (INTAKE_ETIOLOGY_CODES.has(code)) {
    const found = symptoms.filter((s) => INTAKE_LIMITING_SYMPTOMS.test(s));
    if (found.length) {
      return { status: "provisional", text: `${[...new Set(found)].join("; ")} (reported, to be confirmed)`, source: "clinical history (reported, not measured)", basis: [], linked_conditions: [], pending: [] };
    }
  }
  return {
    status: "not_established", text: NO_ETIOLOGY_TEXT, source: null, basis: [], linked_conditions: [], pending: [],
    ...(conditions.length ? { note: `Medical condition(s) supplied (${conditions.join("; ")}) are context only and were not used as the cause. Link one with clinical.etiologies if the dietitian confirms it.` } : {}),
  };
}

// ── Evidence ─────────────────────────────────────────────────────────────

/**
 * One sign. `key` names the underlying finding (bmi, weight-loss, lab:<analyte> ...) so overlap between diagnoses can be found.
 * `provisional` is the reason the sign leans on an assumption; absent means confirmed.
 */
export function sign(text, key, source, basis, provisional = null) {
  return { text, key, source, basis, confirmed: !provisional, ...(provisional ? { provisional_reason: provisional } : {}) };
}

// ── Terminology ──────────────────────────────────────────────────────────

const PREFIX_DOMAIN = { NI: "intake", NC: "clinical", NB: "behavioral-environmental" };
export const domainOfCode = (code) => PREFIX_DOMAIN[String(code).slice(0, 2).toUpperCase()] ?? "behavioral-environmental";

/**
 * Checks one candidate against the terminology the route loaded.
 *   terms undefined (no lookup made) or termsError -> not validated, kept, and the plan says so;
 *   terms present -> the code must exist in the configured edition, its domain must fit and "(specify)" terms need their specify text.
 * Returns { ok, validated, row?, issue? }.
 */
export function checkTerm(code, specify, { terms, termsError, edition = NCP_DEFAULT_EDITION } = {}) {
  if (termsError) return { ok: true, validated: false };
  if (!terms) return { ok: true, validated: false };
  const row = terms[code];
  if (!row) return { ok: false, issue: { code, kind: "unknown_code", message: `${code} is not in the NCP diagnostic terminology loaded for this Worker. The diagnosis was not generated.` } };
  const got = rowEdition(row);
  if (got !== edition) return { ok: false, issue: { code, kind: "edition_mismatch", message: `${code} is stored as edition ${got}, but this Worker is configured for edition ${edition}. The diagnosis was not generated.` } };
  if (row.domain && row.domain !== domainOfCode(code)) return { ok: false, issue: { code, kind: "domain_mismatch", message: `${code} is a ${row.domain} term but its prefix says ${domainOfCode(code)}. The diagnosis was not generated.` } };
  if (row.specify_required && !specify) return { ok: false, issue: { code, kind: "specify_missing", message: `${code} "${row.term}" is a "(specify)" term and no specific nutrient or analyte was available. The diagnosis was not generated.` } };
  return { ok: true, validated: true, row };
}

// ── Consolidation ────────────────────────────────────────────────────────

const dedupeSigns = (signs) => {
  const seen = new Set();
  return signs.filter((s) => { const k = norm(s.text); if (seen.has(k)) return false; seen.add(k); return true; });
};
const SEV_RANK = { mild: 1, moderate: 2, severe: 3 };

/**
 * candidates: [{ code, term, specify?, severity?, signs: [sign()] }] in any order.
 * 1. a candidate without a single sign is not a diagnosis (dropped, reported);
 * 2. the same code is merged (signs unioned, worst severity, specify joined);
 * 3. a lower-priority diagnosis whose every finding is already evidence for a higher-priority one adds nothing and is suppressed.
 * `order` is the priority list. Returns { kept, suppressed, merged, unsupported }.
 */
export function consolidate(candidates, order) {
  const rank = (c) => { const i = order.indexOf(c.code); return i === -1 ? order.length : i; };
  const unsupported = [];
  const byCode = new Map();
  const merged = [];
  for (const c of candidates) {
    const signs = dedupeSigns(c.signs ?? []);
    if (!signs.length) { unsupported.push({ code: c.code, reason: "no supported finding behind it" }); continue; }
    const prev = byCode.get(c.code);
    if (!prev) { byCode.set(c.code, { ...c, signs }); continue; }
    merged.push(c.code);
    prev.signs = dedupeSigns([...prev.signs, ...signs]);
    if ((SEV_RANK[c.severity] ?? 0) > (SEV_RANK[prev.severity] ?? 0)) prev.severity = c.severity;
    if (c.specify) prev.specify = [...new Set([...(prev.specify ? prev.specify.split(", ") : []), ...c.specify.split(", ")])].join(", ");
  }
  const sorted = [...byCode.values()].sort((a, b) => rank(a) - rank(b));
  const kept = [];
  const suppressed = [];
  const covered = new Map(); // key -> code of the diagnosis that already cites it
  for (const c of sorted) {
    const keys = c.signs.map((s) => s.key).filter(Boolean);
    const allCovered = keys.length > 0 && keys.length === c.signs.length && keys.every((k) => covered.has(k));
    if (allCovered) {
      suppressed.push({ code: c.code, reason: `redundant: its findings (${[...new Set(keys)].join(", ")}) are already the evidence for ${[...new Set(keys.map((k) => covered.get(k)))].join(", ")}` });
      continue;
    }
    for (const k of keys) if (!covered.has(k)) covered.set(k, c.code);
    kept.push(c);
  }
  // Overweight/obesity and underweight cannot both describe one weight status.
  const out = [];
  for (const c of kept) {
    const clash = c.code === "NC-3.1" && kept.some((x) => x.code === "NC-3.3") ? "NC-3.3" : c.code === "NC-3.3" && kept.some((x) => x.code === "NC-3.1") ? "NC-3.1" : null;
    if (clash && rank({ code: clash }) < rank(c)) { suppressed.push({ code: c.code, reason: `contradicts ${clash}: one weight status cannot be both underweight and overweight` }); continue; }
    out.push(c);
  }
  return { kept: out, suppressed, merged: [...new Set(merged)], unsupported };
}

/** The PES sentence. Confirmed signs lead; provisional ones follow and are labelled as such. */
export function pesText(problem, etiologyText, signs) {
  const confirmed = signs.filter((s) => s.confirmed).map((s) => s.text);
  const provisional = signs.filter((s) => !s.confirmed).map((s) => s.text);
  let evid;
  if (confirmed.length && provisional.length) evid = `${confirmed.join("; ")} [provisional, to be confirmed: ${provisional.join("; ")}]`;
  else if (confirmed.length) evid = confirmed.join("; ");
  else evid = `[provisional, to be confirmed: ${provisional.join("; ")}]`;
  return `${problem} related to ${etiologyText} as evidenced by ${evid}.`;
}
