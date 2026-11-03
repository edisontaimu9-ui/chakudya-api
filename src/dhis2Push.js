// DHIS2 / OpenHIM push of aggregate surveillance data (v1.84.0).
//
// Sends one month of the nutrition surveillance engine's AGGREGATE counts to DHIS2 as a dataValueSet:
//   for every district x population group x indicator: "screened" (n) and "cases" (case statuses, see INDICATORS).
// Only aggregates leave the Worker, never records. Cells with fewer than SURVEILLANCE_MIN_CELL screened are NOT sent.
// Transport: straight to DHIS2, or through an OpenHIM channel that routes to DHIS2 (set OPENHIM_URL).
//
// Opt-in and off by default (data leaves the system): DHIS2_PUSH = "true", plus a target and DHIS2_MAPPING.
//   Target (one of):
//     OPENHIM_URL   base URL of the OpenHIM channel/route for DHIS2, e.g. https://hie.example.mw:5000/dhis2
//                   secrets OPENHIM_USERNAME + OPENHIM_PASSWORD (OpenHIM client, HTTP Basic)
//     DHIS2_URL     DHIS2 base URL, e.g. https://dhis2.example.mw  (used when OPENHIM_URL is not set)
//                   secret DHIS2_TOKEN (personal access token, "ApiToken") or DHIS2_USERNAME + DHIS2_PASSWORD
//   DHIS2_MAPPING   JSON (a [vars] string): which DHIS2 ids each thing maps to. DHIS2 ids are specific to your instance, so
//                   nothing is guessed: anything unmapped is skipped and listed.
//     { "dataSet": "<uid, optional>",
//       "orgUnits": { "Zomba": "<orgUnit uid>", ... },                       // district name -> organisation unit
//       "elements": { "stunting": { "screened": "<dataElement uid>", "cases": "<dataElement uid>" }, ... },
//       "groupCombos": { "under5": "<categoryOptionCombo uid>", ... } }      // optional: population group -> disaggregation
//   Optional: DHIS2_PUSH_HOUR_CAT (default 8), DHIS2_PUSH_DAY (day of month, 1-28, default 2), DHIS2_STRATEGY (default CREATE_AND_UPDATE).
//
// Schedule: the existing "*/5 * * * *" cron calls runScheduledDhis2Push(), which pushes the PREVIOUS month once, on DHIS2_PUSH_DAY
// in the send hour (KV key dhis2-push:<YYYY-MM>, written after a successful push; a failed push is retried by the next run in the hour).
// Re-pushing a month is safe: DHIS2 CREATE_AND_UPDATE overwrites the same values.
//
// Manual use (admin key): GET /surveillance/dhis2?month=YYYY-MM previews the payload and mapping gaps (nothing is sent);
// POST /surveillance/dhis2?month=YYYY-MM&send=true pushes it now.

import { makeStore, minCell, INDICATORS, parseMonth, addMonths, monthStart } from "./surveillance.js";
import { localDay } from "./tz.js";
import { notify } from "./notify.js";

const CAT_OFFSET_H = 2;
const DEFAULT_HOUR_CAT = 8;
const DEFAULT_DAY = 2;
const PROBE_MIN = 5;
const KV_TTL_S = 45 * 86400;
const TIMEOUT_MS = 30000;
const MAX_CONFLICTS_SHOWN = 5;

const str = (x) => (typeof x === "string" && x.trim() ? x.trim() : null);
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const UID = /^[A-Za-z][A-Za-z0-9]{10}$/;

/** "2026-10-01" -> "202610" (DHIS2 monthly period). */
export const dhis2Period = (monthStr) => monthStr.slice(0, 4) + monthStr.slice(5, 7);

/** Parses and checks DHIS2_MAPPING. Returns { ok, mapping } or { ok:false, problems:[...] }. */
export function parseMapping(raw) {
  let m = raw;
  if (typeof raw === "string") {
    try { m = JSON.parse(raw); } catch { return { ok: false, problems: ["DHIS2_MAPPING is not valid JSON"] }; }
  }
  if (!isObj(m)) return { ok: false, problems: ["DHIS2_MAPPING is missing"] };
  const problems = [];
  const checkUid = (v, where) => { if (!UID.test(String(v))) problems.push(`${where} is not a DHIS2 uid`); };
  if (m.dataSet !== undefined) checkUid(m.dataSet, "dataSet");
  if (!isObj(m.orgUnits) || !Object.keys(m.orgUnits).length) problems.push("orgUnits is empty");
  else for (const [k, v] of Object.entries(m.orgUnits)) checkUid(v, `orgUnits.${k}`);
  if (!isObj(m.elements) || !Object.keys(m.elements).length) problems.push("elements is empty");
  else {
    for (const [k, v] of Object.entries(m.elements)) {
      if (!INDICATORS[k]) { problems.push(`elements.${k} is not a surveillance indicator`); continue; }
      if (!isObj(v) || (!v.screened && !v.cases)) { problems.push(`elements.${k} needs screened and/or cases`); continue; }
      for (const f of ["screened", "cases"]) if (v[f] !== undefined) checkUid(v[f], `elements.${k}.${f}`);
    }
  }
  if (m.groupCombos !== undefined) {
    if (!isObj(m.groupCombos)) problems.push("groupCombos must be an object");
    else for (const [k, v] of Object.entries(m.groupCombos)) checkUid(v, `groupCombos.${k}`);
  }
  return problems.length ? { ok: false, problems } : { ok: true, mapping: m };
}

/**
 * Turns the engine's count rows (district x group x indicator -> {status: n}) into a DHIS2 dataValueSet.
 * Pure. Returns { dataValueSet, stats, gaps }.
 */
export function buildDataValueSet(rows, month, mapping, cell) {
  const period = dhis2Period(month);
  const dataValues = [];
  const stats = { cells_sent: 0, cells_suppressed_small: 0, cells_unmapped: 0 };
  const unmappedDistricts = new Set();
  const unmappedIndicators = new Set();
  for (const r of rows) {
    const def = INDICATORS[r.indicator];
    if (!def || !r.district) continue;
    let n = 0, cases = 0;
    for (const [status, c] of Object.entries(r.counts || {})) {
      const k = Number(c) || 0;
      n += k;
      if (def.case.includes(status)) cases += k;
    }
    if (n < cell) { stats.cells_suppressed_small++; continue; }
    const orgUnit = mapping.orgUnits[r.district];
    const el = mapping.elements[r.indicator];
    if (!orgUnit) unmappedDistricts.add(r.district);
    if (!el) unmappedIndicators.add(r.indicator);
    if (!orgUnit || !el) { stats.cells_unmapped++; continue; }
    const coc = mapping.groupCombos?.[r.population_group];
    const base = { orgUnit, period, ...(coc ? { categoryOptionCombo: coc } : {}) };
    if (el.screened) dataValues.push({ ...base, dataElement: el.screened, value: String(n) });
    if (el.cases) dataValues.push({ ...base, dataElement: el.cases, value: String(cases) });
    stats.cells_sent++;
  }
  dataValues.sort((a, b) => (a.orgUnit + a.dataElement + (a.categoryOptionCombo || "")).localeCompare(b.orgUnit + b.dataElement + (b.categoryOptionCombo || "")));
  return {
    dataValueSet: { ...(mapping.dataSet ? { dataSet: mapping.dataSet } : {}), period, dataValues },
    stats: { ...stats, data_values: dataValues.length },
    gaps: { districts_without_org_unit: [...unmappedDistricts].sort(), indicators_without_data_element: [...unmappedIndicators].sort() },
  };
}

/** Where and how to send. Returns { url, headers, via } or { error }. */
export function resolveTarget(env) {
  const strategy = /^(CREATE|UPDATE|CREATE_AND_UPDATE|DELETE)$/.test(env?.DHIS2_STRATEGY || "") ? env.DHIS2_STRATEGY : "CREATE_AND_UPDATE";
  const path = `/api/dataValueSets?importStrategy=${strategy}&async=false`;
  const basic = (u, p) => `Basic ${btoa(`${u}:${p}`)}`;
  const hdr = { "Content-Type": "application/json", Accept: "application/json" };
  if (str(env?.OPENHIM_URL)) {
    if (!str(env.OPENHIM_USERNAME) || !str(env.OPENHIM_PASSWORD)) return { error: "openhim_credentials_missing" };
    return { via: "openhim", url: env.OPENHIM_URL.replace(/\/+$/, "") + path, headers: { ...hdr, Authorization: basic(env.OPENHIM_USERNAME, env.OPENHIM_PASSWORD) } };
  }
  if (str(env?.DHIS2_URL)) {
    const auth = str(env.DHIS2_TOKEN) ? `ApiToken ${env.DHIS2_TOKEN}` : str(env.DHIS2_USERNAME) && str(env.DHIS2_PASSWORD) ? basic(env.DHIS2_USERNAME, env.DHIS2_PASSWORD) : null;
    if (!auth) return { error: "dhis2_credentials_missing" };
    return { via: "dhis2", url: env.DHIS2_URL.replace(/\/+$/, "") + path, headers: { ...hdr, Authorization: auth } };
  }
  return { error: "no_target" };
}

/** Reads a DHIS2 import summary leniently (v2.3x flat shape and v2.38+ nested shape). */
export function parseImportSummary(body) {
  const s = isObj(body?.response) ? body.response : isObj(body) ? body : {};
  const c = isObj(s.importCount) ? s.importCount : {};
  const conflicts = Array.isArray(s.conflicts) ? s.conflicts : [];
  return {
    status: String(s.status || body?.status || "UNKNOWN").toUpperCase(),
    imported: Number(c.imported) || 0,
    updated: Number(c.updated) || 0,
    ignored: Number(c.ignored) || 0,
    deleted: Number(c.deleted) || 0,
    conflicts: conflicts.length,
    conflict_samples: conflicts.slice(0, MAX_CONFLICTS_SHOWN).map((x) => String(x?.value || x?.message || "").slice(0, 160)),
  };
}

export function dhis2Enabled(env) {
  return env?.DHIS2_PUSH === "true" && env?.SURVEILLANCE_STORE === "true";
}

/** Collects one month and builds the payload. Returns { ok, ... } or { ok:false, reason, problems? }. */
export async function prepareMonth(db, env, month) {
  if (!db) return { ok: false, reason: "no_database" };
  const m = parseMapping(env?.DHIS2_MAPPING);
  if (!m.ok) return { ok: false, reason: "mapping_invalid", problems: m.problems };
  const store = makeStore(db);
  let res;
  try { res = await store.counts({ from: month, to: month, byDistrict: true }); } catch { return { ok: false, reason: "storage_unreadable" }; }
  if (!res.ok) return { ok: false, reason: "storage_unreadable" };
  const built = buildDataValueSet(res.rows, month, m.mapping, minCell(env));
  return { ok: true, month: month.slice(0, 7), ...built };
}

/** Builds and pushes one month. Returns { sent, reason?, ... }. Never throws. */
export async function pushMonth(env, db, month, fetchImpl = fetch) {
  try {
    const prep = await prepareMonth(db, env, month);
    if (!prep.ok) return { sent: false, reason: prep.reason, problems: prep.problems };
    if (!prep.dataValueSet.dataValues.length) return { sent: false, reason: "nothing_to_send", stats: prep.stats, gaps: prep.gaps };
    const target = resolveTarget(env);
    if (target.error) return { sent: false, reason: target.error };
    let res;
    try {
      res = await fetchImpl(target.url, { method: "POST", headers: target.headers, body: JSON.stringify(prep.dataValueSet), signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      return { sent: false, reason: "network_error", via: target.via };
    }
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON reply */ }
    const summary = parseImportSummary(body);
    const ok = res.ok && summary.status !== "ERROR";
    return { sent: ok, reason: ok ? null : `http_${res.status}${summary.status === "ERROR" ? "_import_error" : ""}`, via: target.via, month: prep.month, stats: prep.stats, gaps: prep.gaps, import: summary };
  } catch {
    return { sent: false, reason: "error" };
  }
}

/** The month to push at this instant (the previous Malawi month), or null outside the send day and hour. */
export function pushDue(now, env = {}) {
  const h = parseInt(env.DHIS2_PUSH_HOUR_CAT, 10);
  const hour = Number.isInteger(h) ? Math.min(Math.max(h, 0), 23) : DEFAULT_HOUR_CAT;
  const d = parseInt(env.DHIS2_PUSH_DAY, 10);
  const day = Number.isInteger(d) ? Math.min(Math.max(d, 1), 28) : DEFAULT_DAY;
  const cat = new Date(now.getTime() + CAT_OFFSET_H * 3600000);
  if (cat.getUTCHours() !== hour || cat.getUTCDate() !== day) return null;
  return addMonths(monthStart(cat), -1);
}

/** Called by every cron run. Does nothing unless enabled and due; pushes each month once. */
export async function runScheduledDhis2Push(env, db, now = new Date(), fetchImpl = fetch) {
  if (!db || !dhis2Enabled(env)) return [];
  const month = pushDue(now, env);
  if (!month) return [];
  const kv = env.RATE_LIMIT_KV;
  const key = `dhis2-push:${month.slice(0, 7)}`;
  if (kv ? await kv.get(key).catch(() => null) : now.getUTCMinutes() >= PROBE_MIN) return [];
  const r = await pushMonth(env, db, month, fetchImpl);
  if (r.sent && kv) await kv.put(key, "1", { expirationTtl: KV_TTL_S }).catch(() => {});
  if (!r.sent && r.reason !== "nothing_to_send") {
    await notify(env, "dhis2.push_failed", { reason: r.reason, month: month.slice(0, 7) }, { dedupeKey: `dhis2.push_failed:${r.reason}`, ttlS: 6 * 3600 }).catch(() => {});
  }
  return [{ month: month.slice(0, 7), sent: r.sent, reason: r.reason }];
}

// ── Admin route ───────────────────────────────────────────────────────────────────────────────────

export async function handleDhis2(request, db, env, { success, err }) {
  if (request.method !== "GET" && request.method !== "POST") return err("Method not allowed", 405);
  if (!db) return err("Database not configured", 503);
  if (env?.SURVEILLANCE_STORE !== "true") return err("Surveillance storage is switched off (set SURVEILLANCE_STORE=true after running sql/037_add_surveillance.sql)", 503);
  const sp = new URL(request.url).searchParams;
  const month = sp.get("month") ? parseMonth(sp.get("month")) : addMonths(monthStart(new Date(`${localDay(new Date())}T00:00:00Z`)), -1);
  if (!month) return err("'month' must be like 2026-10", 400);
  if (request.method === "POST") {
    if (sp.get("send") !== "true") return err("Add ?send=true to push this month to DHIS2 now", 400);
    const r = await pushMonth(env, db, month);
    if (r.sent) return success({ sent: true, via: r.via, month: r.month, stats: r.stats, gaps: r.gaps, import: r.import });
    const status = ["mapping_invalid", "no_target", "openhim_credentials_missing", "dhis2_credentials_missing", "nothing_to_send"].includes(r.reason) ? 400 : 502;
    return err(`Not pushed: ${r.reason}${r.problems ? ` (${r.problems.slice(0, 5).join("; ")})` : ""}${r.import?.conflict_samples?.length ? ` [${r.import.conflict_samples.join(" | ")}]` : ""}`, status);
  }
  const prep = await prepareMonth(db, env, month);
  if (!prep.ok) return err(`Cannot build the payload: ${prep.reason}${prep.problems ? ` (${prep.problems.slice(0, 5).join("; ")})` : ""}`, prep.reason === "mapping_invalid" ? 400 : 502);
  const target = resolveTarget(env);
  return success({ month: prep.month, target: target.error ? { configured: false, problem: target.error } : { configured: true, via: target.via }, enabled_for_schedule: dhis2Enabled(env), stats: prep.stats, gaps: prep.gaps, dataValueSet: prep.dataValueSet });
}
