// OpenMRS push of growth Observations (v1.85.0), through OpenMRS's own FHIR R4 module (fhir2).
//
// Chakudya stores no patients. A caller (a clinic app, or an OpenMRS extension) sends the result of
// POST /fhir/Observation/$evaluate-growth together with the OpenMRS patient uuid, and this route writes the measurements
// into that patient's chart as FHIR Observations, with the growth interpretation attached as a note.
//
//   POST /openmrs/push                 (admin key) preview: shows exactly what would be sent, sends nothing
//   POST /openmrs/push?send=true       (admin key) sends it
//   GET  /openmrs/status               (admin key) checks the OpenMRS FHIR endpoint and the login
//
// Body: { "patient": "<OpenMRS patient uuid>", "encounter": "<uuid, optional>", "effectiveDateTime": "<ISO, optional, default now>",
//         "bundle": <Bundle from $evaluate-growth>  |  "observations": [ <Observation>, ... ]  |  "observation": <Observation> }
//
// Off until OPENMRS_URL is set. Config:
//   OPENMRS_URL        the FHIR base, e.g. https://demo.openmrs.org/openmrs/ws/fhir2/R4   ([vars])
//   OPENMRS_USERNAME / OPENMRS_PASSWORD   secrets (HTTP Basic). Use a dedicated low-privilege OpenMRS user, never an admin account.
//   OPENMRS_CONCEPT_MAP   optional JSON ([vars]): replaces a LOINC code with the clinic's own concept coding, e.g.
//                         {"29463-7":{"system":"http://cielterminology.org","code":"5089"}}
//                         OpenMRS only accepts codes that exist in that server's concept dictionary, so a clinic that does not
//                         carry LOINC mappings needs this map. Without it the LOINC coding is sent as is.
//
// What is and is not sent, honestly: only measurements (an Observation with a numeric value and a code) are written, once each
// even when several indicators share a measurement (weight feeds both weight-for-age and weight-for-height). Z-score, percentile
// and status are written into the Observation note, because OpenMRS Observations do not carry Chakudya's component structure.
// Chakudya-only signals (such as acute-malnutrition-signals) have no OpenMRS concept and are listed as skipped.
// Nothing is stored here, and request bodies are never logged.

const LOINC = "http://loinc.org";
const MAX_OBS = 25;
const TIMEOUT_MS = 20000;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const DISCLAIMER = "Screening aid from Chakudya, not a diagnosis.";

const str = (x) => (typeof x === "string" && x.trim() ? x.trim() : null);
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

export function openmrsEnabled(env) {
  return Boolean(str(env?.OPENMRS_URL));
}

/** Validates the config and returns { base, headers } or { error }. */
export function resolveOpenmrs(env) {
  const raw = str(env?.OPENMRS_URL);
  if (!raw) return { error: "openmrs_not_configured" };
  let u;
  try { u = new URL(raw); } catch { return { error: "openmrs_url_invalid" }; }
  const local = ["localhost", "127.0.0.1"].includes(u.hostname);
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) return { error: "openmrs_url_must_be_https" };
  if (!str(env.OPENMRS_USERNAME) || !str(env.OPENMRS_PASSWORD)) return { error: "openmrs_credentials_missing" };
  return {
    base: raw.replace(/\/+$/, ""),
    headers: {
      Authorization: `Basic ${btoa(`${env.OPENMRS_USERNAME}:${env.OPENMRS_PASSWORD}`)}`,
      Accept: "application/fhir+json",
      "Content-Type": "application/fhir+json",
    },
  };
}

/** Reads OPENMRS_CONCEPT_MAP. Returns { map } or { error }. Each value is { system?, code, display? }. */
export function parseConceptMap(raw) {
  if (raw === undefined || raw === null || raw === "") return { map: {} };
  let m = raw;
  if (typeof raw === "string") { try { m = JSON.parse(raw); } catch { return { error: "OPENMRS_CONCEPT_MAP is not valid JSON" }; } }
  if (!isObj(m)) return { error: "OPENMRS_CONCEPT_MAP must be an object" };
  const map = {};
  for (const [loinc, v] of Object.entries(m)) {
    if (!isObj(v) || !str(v.code)) return { error: `OPENMRS_CONCEPT_MAP.${loinc} needs a code` };
    map[loinc] = { ...(str(v.system) ? { system: v.system.trim() } : {}), code: v.code.trim(), ...(str(v.display) ? { display: v.display } : {}) };
  }
  return { map };
}

/** Collects Observation resources from the request body. Returns { observations } or { error }. */
export function collectObservations(body) {
  let list = null;
  if (isObj(body.bundle)) {
    if (body.bundle.resourceType !== "Bundle" || !Array.isArray(body.bundle.entry)) return { error: "'bundle' must be a FHIR Bundle with entries" };
    list = body.bundle.entry.map((e) => e?.resource);
  } else if (isObj(body.observation)) list = [body.observation];
  else if (Array.isArray(body.observations)) list = body.observations;
  else if (body.resourceType === "Observation") list = [body];
  if (!list) return { error: "Send 'bundle', 'observations' or 'observation'" };
  const obs = list.filter((o) => isObj(o) && o.resourceType === "Observation");
  if (!obs.length) return { error: "No Observation resources found" };
  if (obs.length > MAX_OBS) return { error: `Send at most ${MAX_OBS} observations per request` };
  return { observations: obs };
}

const loincOf = (o) => (o.code?.coding || []).find((c) => c.system === LOINC && str(c.code)) || null;
const comp = (o, name) => (o.component || []).find((c) => c.code?.coding?.some((k) => k.code === name));

/** One short line describing a growth observation, from its components. */
export function growthNote(o) {
  const ind = comp(o, "indicator")?.valueCodeableConcept?.coding?.[0]?.display;
  const z = comp(o, "z-score")?.valueQuantity?.value;
  const status = comp(o, "status")?.valueCodeableConcept?.coding?.[0]?.code;
  const bits = [];
  if (ind) bits.push(ind);
  if (typeof z === "number") bits.push(`z-score ${z}`);
  if (status) bits.push(`status ${status}`);
  return bits.length ? `Chakudya growth screen: ${bits.join(", ")}.` : null;
}

/**
 * Turns Chakudya Observations into OpenMRS-ready Observations. Pure.
 * Returns { resources, skipped } where each resource is the exact body to POST.
 */
export function buildOpenmrsObservations(observations, { patient, encounter, effectiveDateTime, conceptMap = {} }) {
  const skipped = [];
  const merged = new Map(); // dedupe key -> { resource, notes:Set }
  for (const o of observations) {
    const loinc = loincOf(o);
    const q = o.valueQuantity;
    if (!loinc) { skipped.push({ reason: "no LOINC code, so no OpenMRS concept", code: o.code?.coding?.[0]?.code || null }); continue; }
    if (!isObj(q) || typeof q.value !== "number" || !Number.isFinite(q.value)) { skipped.push({ reason: "no numeric value", code: loinc.code }); continue; }
    const when = o.effectiveDateTime || effectiveDateTime;
    const key = `${loinc.code}|${q.value}|${q.code || q.unit || ""}|${when}`;
    const note = growthNote(o);
    if (merged.has(key)) { if (note) merged.get(key).notes.add(note); continue; }
    const mapped = conceptMap[loinc.code];
    const coding = mapped
      ? [{ ...(mapped.system ? { system: mapped.system } : {}), code: mapped.code, ...(mapped.display ? { display: mapped.display } : {}) }]
      : [{ system: LOINC, code: loinc.code, ...(loinc.display ? { display: loinc.display } : {}) }];
    const resource = {
      resourceType: "Observation",
      status: "final",
      category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "vital-signs" }] }],
      code: { coding },
      subject: { reference: `Patient/${patient}` },
      ...(encounter ? { encounter: { reference: `Encounter/${encounter}` } } : {}),
      effectiveDateTime: when,
      valueQuantity: { value: q.value, ...(q.unit ? { unit: q.unit } : {}), ...(q.system ? { system: q.system } : {}), ...(q.code ? { code: q.code } : {}) },
    };
    merged.set(key, { resource, notes: new Set(note ? [note] : []) });
  }
  const resources = [];
  for (const { resource, notes } of merged.values()) {
    const text = [...notes, DISCLAIMER].join(" ");
    resources.push({ ...resource, note: [{ text: text.slice(0, 500) }] });
  }
  return { resources, skipped };
}

/** Pulls a short, safe message out of an OpenMRS OperationOutcome. */
export function outcomeMessage(body) {
  const issue = Array.isArray(body?.issue) ? body.issue[0] : null;
  const text = issue?.diagnostics || issue?.details?.text || body?.error?.message || body?.message || "";
  return String(text).replace(/\s+/g, " ").slice(0, 200);
}

async function call(fetchImpl, url, init) {
  try {
    return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return null;
  }
}

/** Sends the resources one by one. Never throws. Returns { sent, pushed, failed, results }. */
export async function sendToOpenmrs(env, resources, fetchImpl = fetch) {
  const target = resolveOpenmrs(env);
  if (target.error) return { sent: false, reason: target.error, pushed: 0, failed: 0, results: [] };
  const results = [];
  for (const r of resources) {
    const res = await call(fetchImpl, `${target.base}/Observation`, { method: "POST", headers: target.headers, body: JSON.stringify(r) });
    if (!res) { results.push({ code: r.code.coding[0].code, ok: false, error: "network_error" }); continue; }
    if (blockedByGateway(res)) { results.push({ code: r.code.coding[0].code, ok: false, status: res.status, error: "blocked_by_gateway" }); continue; }
    let body = null;
    try { body = await res.json(); } catch { /* empty or non-JSON reply */ }
    if (res.ok) {
      const loc = res.headers?.get?.("location") || "";
      const id = body?.id || loc.split("/").filter(Boolean).pop() || null;
      results.push({ code: r.code.coding[0].code, ok: true, id });
    } else {
      results.push({ code: r.code.coding[0].code, ok: false, status: res.status, error: outcomeMessage(body) || `http_${res.status}` });
    }
  }
  const pushed = results.filter((x) => x.ok).length;
  return { sent: pushed === resources.length && resources.length > 0, pushed, failed: results.length - pushed, results };
}

/** A bot-protection page (for example a Cloudflare challenge) answers with HTML, not FHIR, so it is not a login problem. */
export function blockedByGateway(res) {
  const h = (n) => res.headers?.get?.(n) || "";
  return h("cf-mitigated") === "challenge" || (res.status >= 400 && /text\/html/i.test(h("content-type")));
}

/** Checks the FHIR endpoint and the credentials. */
export async function checkOpenmrs(env, fetchImpl = fetch) {
  const target = resolveOpenmrs(env);
  if (target.error) return { ok: false, reason: target.error };
  const res = await call(fetchImpl, `${target.base}/metadata`, { method: "GET", headers: target.headers });
  if (!res) return { ok: false, reason: "network_error" };
  if (blockedByGateway(res)) return { ok: false, reason: "blocked_by_gateway", status: res.status };
  if (res.status === 401 || res.status === 403) return { ok: false, reason: "login_rejected", status: res.status };
  if (!res.ok) return { ok: false, reason: `http_${res.status}`, status: res.status };
  let body = null;
  try { body = await res.json(); } catch { /* ignore */ }
  return { ok: true, fhir_version: body?.fhirVersion || null, software: body?.software?.name || null, software_version: body?.software?.version || null };
}

// ── Route: /openmrs/push and /openmrs/status ──────────────────────────────────────────────────────

export async function handleOpenmrs(request, env, param, { success, err, json, parseBody }, fetchImpl = fetch) {
  if (param === "status") {
    if (request.method !== "GET") return err("Method not allowed", 405);
    if (!openmrsEnabled(env)) return err("OpenMRS is not configured (set OPENMRS_URL)", 503);
    const c = await checkOpenmrs(env, fetchImpl);
    return c.ok ? success(c, { message: "OpenMRS reachable" }) : err(`OpenMRS check failed: ${c.reason}`, c.reason === "login_rejected" || c.reason === "openmrs_credentials_missing" ? 400 : 502);
  }
  if (param !== "push") return err("Use POST /openmrs/push or GET /openmrs/status", 404);
  if (request.method !== "POST") return err("Method not allowed", 405);
  if (!openmrsEnabled(env)) return err("OpenMRS is not configured (set OPENMRS_URL)", 503);
  const body = await parseBody(request);
  if (!isObj(body)) return err("Invalid JSON body");
  const patient = str(body.patient);
  if (!patient || !ID_RE.test(patient)) return err("'patient' must be the OpenMRS patient uuid");
  const encounter = str(body.encounter);
  if (encounter && !ID_RE.test(encounter)) return err("'encounter' must be an OpenMRS encounter uuid");
  let when = new Date().toISOString();
  if (body.effectiveDateTime !== undefined) {
    const t = Date.parse(body.effectiveDateTime);
    if (!str(body.effectiveDateTime) || !Number.isFinite(t)) return err("'effectiveDateTime' must be an ISO date-time");
    when = body.effectiveDateTime;
  }
  const got = collectObservations(body);
  if (got.error) return err(got.error);
  const cm = parseConceptMap(env.OPENMRS_CONCEPT_MAP);
  if (cm.error) return err(cm.error, 500);
  const built = buildOpenmrsObservations(got.observations, { patient, encounter, effectiveDateTime: when, conceptMap: cm.map });
  if (!built.resources.length) return err("Nothing can be written to OpenMRS from these observations (each needs a LOINC code and a numeric value)");
  const send = new URL(request.url).searchParams.get("send") === "true";
  if (!send) return success({ sent: false, preview: true, would_send: built.resources, skipped: built.skipped }, { message: "Preview only. Add ?send=true to write to OpenMRS" });
  const r = await sendToOpenmrs(env, built.resources, fetchImpl);
  if (r.reason) return err(`Not sent: ${r.reason}`, r.reason === "openmrs_not_configured" ? 503 : 400);
  const data = { sent: r.sent, pushed: r.pushed, failed: r.failed, results: r.results, skipped: built.skipped };
  return r.sent
    ? success(data, { message: `Wrote ${r.pushed} observation(s) to OpenMRS` })
    : json({ status: "error", message: r.pushed ? `Only ${r.pushed} of ${r.pushed + r.failed} observation(s) were written` : "No observation was written to OpenMRS", data }, r.pushed ? 207 : 502);
}
