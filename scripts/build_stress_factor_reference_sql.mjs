// Rebuilds sql/041_add_stress_factor_reference_values.sql from scripts/stress_factor_reference_seed.json.
// Run: node scripts/build_stress_factor_reference_sql.mjs
import { readFileSync, writeFileSync } from "node:fs";

const rows = JSON.parse(readFileSync(new URL("./stress_factor_reference_seed.json", import.meta.url), "utf8"));
const q = (s) => (s === null || s === undefined ? "null" : `$q$${s}$q$`);
const n = (x) => (x === null || x === undefined ? "null" : String(x));
const line = (r) =>
  `('${r.condition}', '${r.topic}', '${r.item_key}', ${n(r.band_min)}, ${n(r.band_max)}, ${r.min_inclusive}, ${r.max_inclusive}, ` +
  `$q$${JSON.stringify(r.value)}$q$::jsonb, ${q(r.unit)}, ${q(r.source)}, ${q(r.notes)}, ${r.sort_order})`;

const sql = `-- 041: energy and stress factor reference values, condition = 'stress_factors'.
-- Harris-Benedict coefficients, the Barak et al (2002) clinical stress factor table, the 24-hour energy adjustment factors and the fever (Hardy and DuBois) percentages.
-- Needs sql/039 (creates clinical_reference_values) to have been run first.
-- Run in the Supabase SQL editor. Safe to re-run: rows that already exist are left alone, so edits you make in the table survive.
-- To put one row back to its seed value, delete that row and run this file again.
--
-- Generated from scripts/stress_factor_reference_seed.json by scripts/build_stress_factor_reference_sql.mjs. Do not edit the INSERT block by hand;
-- change the JSON and rebuild, or edit the rows in Supabase.
--
-- Used by POST /stress-factors/* (src/stressFactors.js). The logic stays in code; every coefficient, factor, percentage and text is read from here.

insert into public.clinical_reference_values
  (condition, topic, item_key, band_min, band_max, min_inclusive, max_inclusive, value, unit, source, notes, sort_order)
values
${rows.map(line).join(",\n")}
on conflict (condition, topic, item_key) do nothing;

notify pgrst, 'reload schema';
`;
writeFileSync(new URL("../sql/041_add_stress_factor_reference_values.sql", import.meta.url), sql);
console.log(`wrote sql/041_add_stress_factor_reference_values.sql (${rows.length} rows)`);
