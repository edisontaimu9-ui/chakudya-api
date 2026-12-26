import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { parseMuacFixedQuery, classifyMuacFixed } from "../src/muacFixed.js";

const q = (s) => parseMuacFixedQuery(new URLSearchParams(s));
const c = (age, x) => classifyMuacFixed(age, x, "who_hiv_2008").status;

describe("scheme=who_hiv_2008", () => {
  test("6-11 months: <11 severe, 11-12 moderate, >12 normal", () => {
    assert.equal(c(8, 10.9), "severe");
    assert.equal(c(8, 11), "moderate");
    assert.equal(c(8, 12), "moderate");
    assert.equal(c(8, 12.1), "normal");
  });
  test("12-59 months: <11 severe, 11-13 moderate, >13 normal", () => {
    assert.equal(c(12, 10.9), "severe");
    assert.equal(c(30, 13), "moderate");
    assert.equal(c(59, 13.1), "normal");
  });
  test("5-9 years: <13.5 / 13.5-14.5 / >14.5", () => {
    assert.equal(c(60, 13.4), "severe");
    assert.equal(c(100, 14.5), "moderate");
    assert.equal(c(119, 14.6), "normal");
  });
  test("10-14 years: <16 / 16-18 / >18", () => {
    assert.equal(c(120, 15.9), "severe");
    assert.equal(c(150, 18), "moderate");
    assert.equal(c(179, 18.1), "normal");
  });
  test("adults (15 y+): <18 / 18-21 / >21", () => {
    assert.equal(c(180, 17.9), "severe");
    assert.equal(c(360, 21), "moderate");
    assert.equal(c(360, 21.1), "normal");
  });
  test("group labels and cut-offs", () => {
    assert.deepEqual(classifyMuacFixed(8, 11.5, "who_hiv_2008"), { scheme: "who_hiv_2008", age_group: "6-11 months", status: "moderate", muac_cm: 11.5, cutoffs_cm: { severe_below: 11, normal_above: 12 } });
    assert.equal(classifyMuacFixed(59, 12, "who_hiv_2008").age_group, "12-59 months");
    assert.equal(classifyMuacFixed(60, 14, "who_hiv_2008").age_group, "5-9 years");
  });
});

describe("scheme=cmam (6-59 months, 115 / 125 mm)", () => {
  const k = (age, x) => classifyMuacFixed(age, x, "cmam").status;
  test("<11.5 severe, 11.5 to <12.5 moderate, >=12.5 normal", () => {
    assert.equal(k(18, 11.4), "severe");
    assert.equal(k(18, 11.5), "moderate");
    assert.equal(k(18, 12.4), "moderate");
    assert.equal(k(18, 12.5), "normal");
    assert.equal(k(6, 11.8), "moderate");
    assert.equal(k(59, 13), "normal");
  });
  test("differs from who_hiv_2008 where expected (11.2 cm at 18 months)", () => {
    assert.equal(c(18, 11.2), "moderate");
    assert.equal(k(18, 11.2), "severe");
  });
  test("parser: scheme validated, cmam limited to 6-59 months", () => {
    assert.equal(q("age_months=18&muac_cm=11&scheme=cmam").scheme, "cmam");
    assert.equal(q("age_months=18&muac_cm=11").scheme, "impow");
    assert.ok(q("age_months=60&muac_cm=14&scheme=cmam").error);
    assert.ok(q("age_months=18&muac_cm=11&scheme=bogus").error);
  });
});

describe("parseMuacFixedQuery", () => {
  test("accepts cm and mm", () => {
    assert.equal(q("age_months=8&muac_cm=11.5").muacCm, 11.5);
    assert.equal(q("age_months=8&muac_mm=115").muacCm, 11.5);
  });
  test("rejects bad input", () => {
    assert.ok(q("muac_cm=11").error);
    assert.ok(q("age_months=5&muac_cm=11").error);      // under 6 months
    assert.ok(q("age_months=8.5&muac_cm=11").error);
    assert.ok(q("age_months=8").error);                 // no muac
    assert.ok(q("age_months=8&muac_cm=115").error);     // mm passed as cm
  });
});

describe("scheme=impow (default)", () => {
  const k = (age, x, m) => classifyMuacFixed(age, x, undefined, m).status;
  const band = (age, severe, normal, m) => {
    assert.equal(k(age, severe - 0.1, m), "severe");
    assert.equal(k(age, severe, m), "moderate");
    assert.equal(k(age, normal - 0.1, m), "moderate");
    assert.equal(k(age, normal, m), "normal");
  };
  test("Table 5: 6-59 months, 11.5 / 12.5", () => { band(6, 11.5, 12.5); band(59, 11.5, 12.5); });
  test("Table 6: 5-9 years, 13.5 / 14.5", () => { band(60, 13.5, 14.5); band(119, 13.5, 14.5); });
  test("Table 6: 10-14 years, 16 / 18.5", () => { band(120, 16, 18.5); band(179, 16, 18.5); });
  test("Table 8: pregnant or breastfeeding, 19 / 22", () => { band(150, 19, 22, "pregnant"); band(300, 19, 22, "breastfeeding"); });
  test("other people 15 years and over use NCST 2017: 18.5/22 to 18 years, 19/22 from 19", () => {
    const at = (m, x) => classifyMuacFixed(m, x).status;
    assert.deepEqual([at(180, 18.4), at(180, 18.5), at(227, 22), at(228, 18.9), at(228, 19), at(360, 21.9), at(360, 22)], ["severe", "moderate", "normal", "severe", "moderate", "moderate", "normal"]);
    assert.equal(classifyMuacFixed(360, 21).scheme, "ncst");
  });
  test("maternal_status is validated", () => {
    assert.equal(q("age_months=300&muac_cm=20&maternal_status=pregnant").maternalStatus, "pregnant");
    assert.ok(q("age_months=60&muac_cm=20&maternal_status=pregnant").error);
    assert.ok(q("age_months=300&muac_cm=20&maternal_status=x").error);
    assert.ok(q("age_months=300&muac_cm=20&maternal_status=pregnant&scheme=who_hiv_2008").error);
  });
});
