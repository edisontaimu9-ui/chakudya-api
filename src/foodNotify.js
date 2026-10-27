// Telegram notifications for the packaged-food review flow (v1.70.0).
//   food.submitted  POST /packaged/submit and POST /packaged/scan (a new pending row, or a rejected barcode resubmitted)
//   food.approved   POST /packaged/:id/approve
//   food.rejected   POST /packaged/:id/reject (with the reviewer's reason)
// Called from the router after the handler has built its response; it reads a clone of that response, so the caller's
// response is never touched, and it only notifies when the handler succeeded. Duplicate barcodes (409) never notify.
// The message holds the product name, barcode, row id, how it arrived, and for reviews the reviewer label and reason.
// It never holds the submitter (IP or key), photos, or raw label text. notify.js scrubs and caps everything.

import { notify } from "./notify.js";

const REVIEW_TTL_S = 6 * 3600;

function rowOf(body) {
  const d = body?.data;
  return Array.isArray(d) ? d[0] : d;
}

/**
 * kind: "submitted" | "approved" | "rejected". info: { id, via: "submit" | "scan" }.
 * Resolves to notify()'s result, or { sent: false, reason } when there is nothing to send. Never throws.
 */
export async function notifyFoodEvent(env, kind, response, info = {}) {
  try {
    if (!response || !response.ok) return { sent: false, reason: "not_success" };
    const body = await response.clone().json();
    if (body?.status !== "success" || body.already_exists) return { sent: false, reason: "not_new" };
    const row = rowOf(body) || {};
    const id = row.id ?? info.id;
    if (id == null) return { sent: false, reason: "no_id" };

    const fields = { id, product: row.product_name, barcode: row.barcode };
    if (kind === "submitted") {
      fields.via = info.via;
      if (body.needs_review) fields.review = "needs a careful check (low scan confidence or calories mismatch)";
      if (body.resubmission_of_rejected != null) fields.note = "resubmitted after an earlier rejection";
      if (info.via === "scan" && typeof row.ai_confidence === "number") fields.confidence = Math.round(row.ai_confidence * 100) + "%";
    } else {
      fields.by = row.reviewed_by;
      if (kind === "rejected") fields.reason = row.rejection_reason;
    }

    const resub = kind === "submitted" && body.resubmission_of_rejected != null ? "resub" : "new";
    return await notify(env, `food.${kind}`, fields, {
      dedupeKey: kind === "submitted" ? `food.submitted:${id}:${resub}` : `food.${kind}:${id}`,
      ttlS: REVIEW_TTL_S,
    });
  } catch (_) {
    return { sent: false, reason: "error" };
  }
}
