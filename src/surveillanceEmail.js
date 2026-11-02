// Scheduled nutrition surveillance report email (v1.83.0), sent through the existing Gmail sender (src/welcomeEmail.js).
//   weekly  every Monday at SURVEILLANCE_REPORT_HOUR_CAT (default 07:00 Malawi time), covering the last 12 months
//           (SURVEILLANCE_REPORT_MONTHS, 1 to 36) with the same engine as GET /surveillance/insights.
// Recipient: SURVEILLANCE_REPORT_TO, else the summary recipient (SUMMARY_EMAIL_TO). Off with SURVEILLANCE_REPORT_EMAIL="false".
// Needs SURVEILLANCE_STORE="true" and sql/037, plus the same GMAIL_* secrets as the other emails.
//
// No new cron: the existing "*/5 * * * *" trigger calls runScheduledSurveillanceReport(), which only acts during
// the send hour on Monday and sends once per week (KV key surveillance-report:<date>, written after a successful send).
// Without KV only the first 5-minute run of the hour sends.
//
// Privacy: the report is built from the same aggregated insights as the API. Cells under SURVEILLANCE_MIN_CELL are
// already hidden there, and the email holds districts, counts and percentages only, never record-level data.
//
// Manual use (admin key): GET /surveillance/report previews it (JSON plus text), POST /surveillance/report?send=true sends it now.

import { buildInsights, makeStore, minCell, resolveWindow, GROUPS, DEFAULT_MIN_N, DATA_CAVEAT } from "./surveillance.js";
import { localDay } from "./tz.js";
import { sendGmail, emailEnabled, isValidEmail, cleanLine } from "./welcomeEmail.js";
import { summaryRecipient } from "./summaryEmail.js";
import { notify } from "./notify.js";

const DEFAULT_HOUR_CAT = 7;
const CAT_OFFSET_H = 2;
const PROBE_MIN = 5;
const KV_TTL_S = 10 * 86400;
const MAX_LISTED = 12;
const PRIORITY_LABEL = { critical: "CRITICAL", high: "HIGH", medium: "MEDIUM", info: "INFO" };

export function reportEnabled(env) {
  return env?.SURVEILLANCE_REPORT_EMAIL !== "false" && env?.SURVEILLANCE_STORE === "true" && emailEnabled(env);
}

export function reportRecipient(env) {
  const to = cleanLine(env?.SURVEILLANCE_REPORT_TO || "", 254);
  return to && isValidEmail(to) ? to : summaryRecipient(env);
}

function reportMonths(env) {
  const n = parseInt(env?.SURVEILLANCE_REPORT_MONTHS ?? "", 10);
  return Number.isInteger(n) && n >= 1 && n <= 36 ? n : 12;
}

/** Is a report due at this instant? Monday (Malawi time) in the send hour. Returns the Malawi date or null. */
export function reportDue(now, env = {}) {
  const h = parseInt(env.SURVEILLANCE_REPORT_HOUR_CAT, 10);
  const hour = Number.isInteger(h) ? Math.min(Math.max(h, 0), 23) : DEFAULT_HOUR_CAT;
  const cat = new Date(now.getTime() + CAT_OFFSET_H * 3600000);
  if (cat.getUTCHours() !== hour || cat.getUTCDay() !== 1) return null;
  return localDay(now);
}

/** Collects the insights for the report. Returns { ok, data } or { ok:false, reason }. */
export async function collectReport(db, env, now = new Date()) {
  if (!db) return { ok: false, reason: "no_database" };
  const win = resolveWindow(new URLSearchParams({ months: String(reportMonths(env)) }), now);
  if (win.error) return { ok: false, reason: "bad_window" };
  try {
    const built = await buildInsights(makeStore(db), { groups: GROUPS, from: win.from, to: win.to, minN: DEFAULT_MIN_N, cell: minCell(env) });
    if (!built.ok) return { ok: false, reason: "storage_unreadable" };
    return { ok: true, data: built.data };
  } catch (_) {
    return { ok: false, reason: "storage_unreadable" };
  }
}

export function composeSubject(data, day) {
  const s = data.summary;
  const urgent = s.critical + s.high;
  const lead = urgent ? `${urgent} priority finding${urgent === 1 ? "" : "s"}` : s.insights ? `${s.insights} finding${s.insights === 1 ? "" : "s"}` : "no new findings";
  return `Chakudya nutrition surveillance report ${day}: ${lead}`;
}

export function composeText(data, day) {
  const L = [];
  const q = data.data_quality || {};
  const s = data.summary;
  L.push(`CHAKUDYA NUTRITION SURVEILLANCE REPORT, week of ${day}`);
  L.push(`Window: ${data.window.from} to ${data.window.to} (${q.months_in_window ?? "?"} months)`);
  L.push("");
  L.push("OVERVIEW");
  L.push(`  Records in window: ${q.records ?? "n/a"}`);
  L.push(`  Districts reporting: ${q.districts_reporting ?? "?"} of ${q.districts_total ?? 28}`);
  L.push(`  Findings: ${s.insights} (critical ${s.critical}, high ${s.high}, medium ${s.medium}, info ${s.info})`);
  L.push(`  Compared: recent ${data.comparison_windows.recent} against baseline ${data.comparison_windows.baseline}`);
  L.push("");
  const list = data.insights.slice(0, MAX_LISTED);
  if (!list.length) {
    L.push("FINDINGS");
    L.push("  No hotspots, rising districts or trends met the reporting thresholds this week.");
  } else {
    L.push(`FINDINGS (top ${list.length} of ${s.insights}, most urgent first)`);
    list.forEach((i, n) => {
      L.push("");
      L.push(`${n + 1}. [${PRIORITY_LABEL[i.priority] || i.priority}] ${i.title}`);
      L.push(`   ${i.detail}`);
      if (i.confidence) L.push(`   Confidence: ${i.confidence}`);
      const acts = (i.suggested_actions || []).slice(0, 2);
      acts.forEach((a) => L.push(`   Action: ${a}`));
    });
    if (s.insights > list.length) {
      L.push("");
      L.push(`${s.insights - list.length} further finding(s) are available from GET /surveillance/insights.`);
    }
  }
  if (q.notes?.length) {
    L.push("");
    L.push("DATA QUALITY");
    q.notes.forEach((n) => L.push(`  - ${n}`));
  }
  L.push("");
  L.push(DATA_CAVEAT);
  L.push("");
  L.push("Sent automatically. Preview or resend: GET or POST /surveillance/report (admin key).");
  return L.join("\n");
}

/** Builds and sends one report. Returns { sent, reason?, subject }. Never throws. */
export async function sendReport(env, db, now = new Date(), fetchImpl = fetch) {
  try {
    const day = localDay(now);
    const got = await collectReport(db, env, now);
    if (!got.ok) return { sent: false, reason: got.reason };
    const subject = composeSubject(got.data, day);
    const result = await sendGmail(env, { to: reportRecipient(env), subject, text: composeText(got.data, day) }, fetchImpl);
    if (!result.sent) await notify(env, "email.failed", { reason: result.reason, kind: "surveillance_report" }, { dedupeKey: `email.failed:${result.reason}`, ttlS: 6 * 3600 }).catch(() => {});
    return { ...result, subject };
  } catch (_) {
    return { sent: false, reason: "error" };
  }
}

/** Called by every cron run. Does nothing outside the Monday send hour, and sends at most once per week. */
export async function runScheduledSurveillanceReport(env, db, now = new Date(), fetchImpl = fetch) {
  if (!db || !reportEnabled(env)) return [];
  const day = reportDue(now, env);
  if (!day) return [];
  const kv = env.RATE_LIMIT_KV;
  const key = `surveillance-report:${day}`;
  if (kv ? await kv.get(key).catch(() => null) : now.getUTCMinutes() >= PROBE_MIN) return [];
  const r = await sendReport(env, db, now, fetchImpl);
  if (r.sent && kv) await kv.put(key, "1", { expirationTtl: KV_TTL_S }).catch(() => {});
  return [{ day, sent: r.sent, reason: r.reason }];
}

// ── Admin route: GET /surveillance/report (preview) and POST ?send=true ─────────────────────────

export async function handleSurveillanceReport(request, db, env, { success, err }) {
  if (request.method !== "GET" && request.method !== "POST") return err("Method not allowed", 405);
  if (!db) return err("Database not configured", 503);
  if (env?.SURVEILLANCE_STORE !== "true") return err("Surveillance storage is switched off (set SURVEILLANCE_STORE=true after running sql/037_add_surveillance.sql)", 503);
  const now = new Date();
  if (request.method === "POST") {
    if (new URL(request.url).searchParams.get("send") !== "true") return err("Add ?send=true to send the report now", 400);
    if (!emailEnabled(env)) return err("Email is not configured (GMAIL_* secrets)", 400);
    const r = await sendReport(env, db, now);
    return r.sent ? success({ sent: true, subject: r.subject }) : err(`Not sent: ${r.reason}`, 502);
  }
  const got = await collectReport(db, env, now);
  if (!got.ok) return err(`Could not build the report: ${got.reason}`, 502);
  const day = localDay(now);
  return success({ subject: composeSubject(got.data, day), text: composeText(got.data, day), data: got.data });
}
