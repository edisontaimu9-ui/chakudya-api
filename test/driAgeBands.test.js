import test from "node:test";
import assert from "node:assert/strict";
import { resolveDriLifeStage, amdrBucketForAge, sodiumCdrrForAge } from "../src/dri_data.js";

test("an age between birthdays belongs to the band of its completed years", () => {
  for (const [age, sex, code] of [
    [3.5, "female", "child_1_3"], [8.9, "male", "child_4_8"], [13.5, "female", "female_9_13"],
    [18.5, "female", "female_14_18"], [30.5, "female", "female_19_30"], [50.5, "male", "male_31_50"],
    [70.5, "male", "male_51_70"], [71.2, "male", "male_71_plus"],
  ]) assert.equal(resolveDriLifeStage(age, sex, "normal")?.code, code, `${age} ${sex}`);
  assert.equal(resolveDriLifeStage(18.5, "female", "pregnancy")?.code, "pregnancy_14_18");
  assert.equal(resolveDriLifeStage(30.5, "female", "lactation")?.code, "lactation_19_30");
});

test("macronutrient range and sodium limit follow the same rule", () => {
  assert.equal(amdrBucketForAge(3.5), "children_1_3");
  assert.equal(amdrBucketForAge(18.5), "children_4_18");
  assert.equal(sodiumCdrrForAge(3.5)?.mg_per_day, 1200);
  assert.equal(sodiumCdrrForAge(18.5)?.mg_per_day, 2300);
});

test("infant bands and whole years are unchanged", () => {
  assert.equal(resolveDriLifeStage(0.75, null, "normal")?.code, "infant_7_12mo");
  assert.equal(resolveDriLifeStage(31, "female", "normal")?.code, "female_31_50");
  assert.equal(resolveDriLifeStage(150, "male", "normal")?.code, "male_71_plus");
  assert.equal(resolveDriLifeStage(null, "male", "normal")?.code, "infant_0_6mo");
  assert.equal(resolveDriLifeStage("x", "male", "normal"), null);
});
