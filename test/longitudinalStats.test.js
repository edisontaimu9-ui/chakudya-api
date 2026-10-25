import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mean, sd, quantile, median, tCdf, tQuantile, incompleteBeta, meanSummary, ols, welchDifference } from "../src/longitudinalStats.js";

const near = (a, b, tol = 1e-3) => assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);

describe("Student's t", () => {
  test("97.5% quantiles match the published t table", () => {
    for (const [df, expected] of [[1, 12.7062], [2, 4.3027], [3, 3.1824], [5, 2.5706], [10, 2.2281], [20, 2.0860], [30, 2.0423], [60, 2.0003], [120, 1.9799]]) near(tQuantile(0.975, df), expected, 5e-4);
  });
  test("other quantiles, symmetry and the median", () => {
    near(tQuantile(0.995, 10), 3.1693, 5e-4);
    near(tQuantile(0.9, 4), 1.5332, 5e-4);
    near(tQuantile(0.025, 10), -2.2281, 5e-4);
    assert.equal(tQuantile(0.5, 7), 0);
  });
  test("bad inputs give null", () => {
    assert.equal(tQuantile(0.975, 0), null);
    assert.equal(tQuantile(0, 5), null);
    assert.equal(tQuantile(1, 5), null);
  });
  test("CDF is the inverse of the quantile, also for fractional df (Welch)", () => {
    for (const df of [1.5, 4, 7.09, 36.9]) near(tCdf(tQuantile(0.975, df), df), 0.975, 1e-9);
    near(tCdf(0, 5), 0.5, 1e-12);
  });
  test("incomplete beta edge values", () => {
    assert.equal(incompleteBeta(0, 2, 3), 0);
    assert.equal(incompleteBeta(1, 2, 3), 1);
    near(incompleteBeta(0.5, 2, 2), 0.5, 1e-10); // symmetric
  });
});

describe("descriptive statistics", () => {
  test("mean, sd, quantiles ignore non-numbers", () => {
    assert.equal(mean([1, 2, 3, null, undefined, NaN]), 2);
    assert.equal(mean([]), null);
    near(sd([2, 4, 4, 4, 5, 5, 7, 9]), 2.13809, 1e-5);
    assert.equal(sd([5]), null);
    assert.equal(median([5, 1, 3]), 3);
    assert.equal(median([1, 2, 3, 4]), 2.5);
    assert.equal(quantile([1, 2, 3, 4], 0.25), 1.75); // R type 7
    assert.equal(quantile([], 0.5), null);
  });
  test("mean summary has a t interval", () => {
    const s = meanSummary([1, 2, 3, 4, 5]);
    assert.equal(s.n, 5);
    assert.equal(s.mean, 3);
    near(s.sd, 1.5811, 1e-4);
    near(s.se, 0.7071, 1e-4);
    near(s.ci95[0], 1.0368, 1e-3);
    near(s.ci95[1], 4.9632, 1e-3);
  });
  test("one value has a mean but no spread or interval; none has nothing", () => {
    assert.deepEqual(meanSummary([4]), { n: 1, mean: 4, sd: null, se: null, ci95: null });
    assert.deepEqual(meanSummary([]), { n: 0, mean: null, sd: null, se: null, ci95: null });
  });
});

describe("least squares trend", () => {
  test("slope, intercept, SE and interval by hand", () => {
    // points (0,1) (1,3) (2,5) (3,7.5): sxy 10.75, sxx 5, slope 2.15
    const f = ols([0, 1, 2, 3], [1, 3, 5, 7.5]);
    near(f.slope, 2.15, 1e-9);
    near(f.intercept, 0.9, 1e-9);
    near(f.se, 0.0866, 1e-4);
    near(f.ci95[0], 2.15 - 4.3027 * 0.0866, 1e-3);
    near(f.r2, 0.99677, 1e-4);
  });
  test("two points give an exact slope with no SE; a vertical or single set gives null", () => {
    const f = ols([0, 10], [5, 15]);
    assert.equal(f.slope, 1);
    assert.equal(f.se, null);
    assert.equal(f.ci95, null);
    assert.equal(ols([1, 1], [2, 3]), null);
    assert.equal(ols([1], [2]), null);
  });
  test("a flat series has slope 0 and no r2", () => {
    const f = ols([0, 1, 2], [4, 4, 4]);
    assert.equal(f.slope, 0);
    assert.equal(f.r2, null);
  });
  test("skips pairs with a missing value", () => {
    const f = ols([0, 1, 2, 3], [1, null, 3, 4]);
    assert.equal(f.n, 3);
  });
});

describe("Welch difference", () => {
  test("worked example: [1,2,3] against [3,4,5]", () => {
    const w = welchDifference([1, 2, 3], [3, 4, 5]);
    near(w.difference, -2, 1e-12);
    near(w.se, Math.sqrt(2 / 3), 1e-12);
    near(w.df, 4, 1e-9);
    near(w.ci95[0], -2 - 2.7764 * Math.sqrt(2 / 3), 2e-3);
    near(w.ci95[1], -2 + 2.7764 * Math.sqrt(2 / 3), 2e-3);
  });
  test("needs two per group; identical constant groups have a zero-width interval", () => {
    assert.equal(welchDifference([1], [1, 2]), null);
    assert.deepEqual(welchDifference([2, 2], [1, 1]), { difference: 1, se: 0, df: null, ci95: [1, 1] });
  });
});
