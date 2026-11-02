// Unit tests for src/pesRules.js: etiology, evidence, terminology validation, duplicate handling.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { configuredEdition, rowEdition, parseEtiologies, resolveEtiology, sign, checkTerm, consolidate, pesText, NO_ETIOLOGY_TEXT } from "../src/pesRules.js";

const ORDER = ["NI-5.2", "NC-3.2", "NC-3.1", "NC-3.3", "NI-1.4"];
const row = (code, over = {}) => ({ code, term: `Term ${code}`, domain: code.startsWith("NI") ? "intake" : "clinical", specify_required: false, use_with_caution: false, edition: "2006", ...over });

describe("edition", () => {
  test("defaults to 2006 and reads NCP_TERMINOLOGY_VERSION", () => {
    assert.equal(configuredEdition({}), "2006");
    assert.equal(configuredEdition(undefined), "2006");
    assert.equal(configuredEdition({ NCP_TERMINOLOGY_VERSION: " 2020 " }), "2020");
    assert.equal(configuredEdition({ NCP_TERMINOLOGY_VERSION: "  " }), "2006");
    assert.equal(rowEdition({}), "2006");
    assert.equal(rowEdition({ edition: "2020" }), "2020");
  });
});

describe("parseEtiologies", () => {
  test("accepts a code or a list, defaults to suspected, upper-cases codes", () => {
    const r = parseEtiologies([{ diagnosis: "nc-3.2", text: "limited access to food" }, { diagnosis: ["NI-1.4", "NI-52.1"], text: "nausea", status: "confirmed" }], []);
    assert.equal(r.ok, true);
    assert.deepEqual(r.data[0], { codes: ["NC-3.2"], text: "limited access to food", status: "suspected", basis: null, condition: null });
    assert.deepEqual(r.data[1].codes, ["NI-1.4", "NI-52.1"]);
  });
  test("rejects a missing or malformed diagnosis code, empty text and bad status", () => {
    assert.match(parseEtiologies([{ text: "x" }], []).error, /diagnosis/);
    assert.match(parseEtiologies([{ diagnosis: "malnutrition", text: "x" }], []).error, /NCP code/);
    assert.match(parseEtiologies([{ diagnosis: "NC-3.2", text: " " }], []).error, /text/);
    assert.match(parseEtiologies([{ diagnosis: "NC-3.2", text: "x", status: "sure" }], []).error, /status/);
    assert.match(parseEtiologies("nope", []).error, /list/);
  });
  test("a linked condition must be one the caller supplied", () => {
    assert.match(parseEtiologies([{ diagnosis: "NC-3.2", text: "x", condition: "TB" }], ["advanced HIV"]).error, /clinical\.conditions/);
    const ok = parseEtiologies([{ diagnosis: "NC-3.2", text: "wasting in advanced HIV", condition: "ADVANCED hiv" }], ["advanced HIV"]);
    assert.equal(ok.data[0].condition, "advanced HIV");
  });
});

describe("resolveEtiology", () => {
  test("a medical condition alone is never the cause", () => {
    const e = resolveEtiology("NC-3.2", { conditions: ["advanced HIV"] });
    assert.equal(e.status, "not_established");
    assert.equal(e.text, NO_ETIOLOGY_TEXT);
    assert.doesNotMatch(JSON.stringify(e.text), /HIV/);
    assert.match(e.note, /context only/);
  });
  test("a clinician-confirmed etiology wins, and a linked condition is recorded", () => {
    const list = parseEtiologies([
      { diagnosis: "NC-3.2", text: "increased losses with chronic diarrhoea", status: "confirmed", condition: "advanced HIV" },
      { diagnosis: "NC-3.2", text: "limited food access" },
    ], ["advanced HIV"]).data;
    const e = resolveEtiology("NC-3.2", { etiologies: list, conditions: ["advanced HIV"] });
    assert.equal(e.status, "confirmed");
    assert.equal(e.text, "increased losses with chronic diarrhoea; possibly limited food access");
    assert.deepEqual(e.linked_conditions, ["advanced HIV"]);
  });
  test("a suspected etiology is provisional and says so; other codes do not inherit it", () => {
    const list = parseEtiologies([{ diagnosis: "NC-3.2", text: "limited food access" }], []).data;
    assert.match(resolveEtiology("NC-3.2", { etiologies: list }).text, /\(suspected, to be confirmed\)$/);
    assert.equal(resolveEtiology("NC-3.2", { etiologies: list }).status, "provisional");
    assert.equal(resolveEtiology("NC-3.3", { etiologies: list }).status, "not_established");
  });
  test("reported symptoms that limit intake are a provisional cause for intake diagnoses only", () => {
    const e = resolveEtiology("NI-1.4", { symptoms: ["nausea", "headache", "mouth sores"] });
    assert.equal(e.status, "provisional");
    assert.match(e.text, /nausea; mouth sores \(reported, to be confirmed\)/);
    assert.doesNotMatch(e.text, /headache/);
    assert.equal(resolveEtiology("NC-3.3", { symptoms: ["nausea"] }).status, "not_established");
  });
  test("poor appetite is a sign, so it is not also used as the cause", () => {
    assert.equal(resolveEtiology("NI-1.4", { symptoms: ["loss of appetite"] }).status, "not_established");
  });
});

describe("checkTerm", () => {
  const edition = "2006";
  test("not validated (and kept) when no terminology was supplied or the read failed", () => {
    assert.deepEqual(checkTerm("NC-3.1", undefined, { edition }), { ok: true, validated: false });
    assert.deepEqual(checkTerm("NC-3.1", undefined, { termsError: "down", edition }), { ok: true, validated: false });
  });
  test("a known code in the configured edition validates and returns its row", () => {
    const r = checkTerm("NC-3.1", undefined, { terms: { "NC-3.1": row("NC-3.1") }, edition });
    assert.equal(r.ok, true);
    assert.equal(r.validated, true);
    assert.equal(r.row.term, "Term NC-3.1");
  });
  test("unknown code, other edition, domain mismatch and missing specify are refused with a reason", () => {
    assert.equal(checkTerm("NC-9.9", undefined, { terms: {}, edition }).issue.kind, "unknown_code");
    assert.equal(checkTerm("NC-3.1", undefined, { terms: { "NC-3.1": row("NC-3.1", { edition: "2020" }) }, edition }).issue.kind, "edition_mismatch");
    assert.equal(checkTerm("NC-3.1", undefined, { terms: { "NC-3.1": row("NC-3.1", { domain: "intake" }) }, edition }).issue.kind, "domain_mismatch");
    const sp = checkTerm("NI-55.1", undefined, { terms: { "NI-55.1": row("NI-55.1", { specify_required: true }) }, edition });
    assert.equal(sp.issue.kind, "specify_missing");
    assert.equal(checkTerm("NI-55.1", "Iron", { terms: { "NI-55.1": row("NI-55.1", { specify_required: true }) }, edition }).ok, true);
  });
  test("a row stored without an edition counts as the default edition", () => {
    const r = row("NC-3.1"); delete r.edition;
    assert.equal(checkTerm("NC-3.1", undefined, { terms: { "NC-3.1": r }, edition: "2006" }).ok, true);
    assert.equal(checkTerm("NC-3.1", undefined, { terms: { "NC-3.1": r }, edition: "2020" }).issue.kind, "edition_mismatch");
  });
});

describe("consolidate", () => {
  const c = (code, signs, extra = {}) => ({ code, term: code, signs, ...extra });
  test("the same code is merged: signs unioned once, worst severity, specify joined", () => {
    const r = consolidate([
      c("NC-2.2", [sign("Hb low (8 g/dL)", "lab:hb", "biochemistry", "measured")], { specify: "Hb", severity: "mild" }),
      c("NC-2.2", [sign("hb low (8 g/dL)", "lab:hb", "biochemistry", "measured"), sign("Ferritin low", "lab:ferritin", "biochemistry", "measured")], { specify: "Ferritin", severity: "severe" }),
    ], ORDER);
    assert.equal(r.kept.length, 1);
    assert.deepEqual(r.kept[0].signs.map((s) => s.text), ["Hb low (8 g/dL)", "Ferritin low"]);
    assert.equal(r.kept[0].severity, "severe");
    assert.equal(r.kept[0].specify, "Hb, Ferritin");
    assert.deepEqual(r.merged, ["NC-2.2"]);
  });
  test("a candidate with no findings is not a diagnosis", () => {
    const r = consolidate([c("NC-3.1", [])], ORDER);
    assert.equal(r.kept.length, 0);
    assert.equal(r.unsupported[0].code, "NC-3.1");
  });
  test("a lower-priority diagnosis resting only on findings already used is suppressed, with the reason", () => {
    const bmi = () => sign("BMI 15", "bmi", "anthropometry", "calculated");
    const r = consolidate([c("NC-3.1", [bmi()]), c("NI-5.2", [bmi(), sign("muscle loss", "nfpe:sites", "nfpe", "observed")])], ORDER);
    assert.deepEqual(r.kept.map((x) => x.code), ["NI-5.2"]);
    assert.equal(r.suppressed[0].code, "NC-3.1");
    assert.match(r.suppressed[0].reason, /already the evidence for NI-5\.2/);
  });
  test("a diagnosis with any finding of its own is kept", () => {
    const r = consolidate([c("NI-5.2", [sign("BMI 15", "bmi", "a", "b")]), c("NC-3.1", [sign("BMI 15", "bmi", "a", "b"), sign("MUAC low", "muac", "a", "b")])], ORDER);
    assert.deepEqual(r.kept.map((x) => x.code), ["NI-5.2", "NC-3.1"]);
  });
  test("underweight and overweight cannot both stand", () => {
    const r = consolidate([c("NC-3.1", [sign("a", "k1", "s", "b")]), c("NC-3.3", [sign("b", "k2", "s", "b")])], ORDER);
    assert.deepEqual(r.kept.map((x) => x.code), ["NC-3.1"]);
    assert.match(r.suppressed[0].reason, /contradicts NC-3\.1/);
  });
  test("output follows the priority order, not the input order", () => {
    const r = consolidate([c("NI-1.4", [sign("a", "k1", "s", "b")]), c("NC-3.2", [sign("b", "k2", "s", "b")])], ORDER);
    assert.deepEqual(r.kept.map((x) => x.code), ["NC-3.2", "NI-1.4"]);
  });
});

describe("pesText", () => {
  const conf = sign("BMI 15", "bmi", "a", "b");
  const prov = sign("intake 40% of estimated need", "i", "a", "b", "estimated need");
  test("confirmed signs lead and provisional ones are labelled", () => {
    assert.equal(pesText("Underweight", "cause X", [conf]), "Underweight related to cause X as evidenced by BMI 15.");
    assert.equal(pesText("Inadequate energy intake", "cause X", [conf, prov]), "Inadequate energy intake related to cause X as evidenced by BMI 15 [provisional, to be confirmed: intake 40% of estimated need].");
    assert.equal(pesText("Inadequate energy intake", "cause X", [prov]), "Inadequate energy intake related to cause X as evidenced by [provisional, to be confirmed: intake 40% of estimated need].");
  });
});
