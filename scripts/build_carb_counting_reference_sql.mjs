// Rebuilds sql/042_add_carb_counting_reference_values.sql from scripts/carb_counting_reference_seed.json.
// Run: node scripts/build_carb_counting_reference_sql.mjs
import { readFileSync, writeFileSync } from "node:fs";

const rows = JSON.parse(readFileSync(new URL("./carb_counting_reference_seed.json", import.meta.url), "utf8"));
const q = (s) => (s === null || s === undefined ? "null" : `$q$${s}$q$`);
const n = (x) => (x === null || x === undefined ? "null" : String(x));
const line = (r) =>
  `('${r.condition}', '${r.topic}', '${r.item_key}', ${n(r.band_min)}, ${n(r.band_max)}, ${r.min_inclusive}, ${r.max_inclusive}, ` +
  `$q$${JSON.stringify(r.value)}$q$::jsonb, ${q(r.unit)}, ${q(r.source)}, ${q(r.notes)}, ${r.sort_order})`;

const sql = `-- 042: carbohydrate counting and insulin dose reference values, condition = 'carb_counting'.
-- Foods that do and do not affect blood glucose, handy carbohydrate measures and weighing rules, insulin types, the default correction factor and dose rounding, formula and note texts, and the stepwise dose adjustment approach and checklist.
-- Needs sql/039 (creates clinical_reference_values) to have been run first.
-- Run in the Supabase SQL editor. Safe to re-run: rows that already exist are left alone, so edits you make in the table survive.
-- To put one row back to its seed value, delete that row and run this file again.
--
-- Generated from scripts/carb_counting_reference_seed.json by scripts/build_carb_counting_reference_sql.mjs. Do not edit the INSERT block by hand;
-- change the JSON and rebuild, or edit the rows in Supabase.
--
-- Used by /carb-counting/* (src/carbCounting.js). The logic stays in code; every list, measure, default, insulin profile and text is read from here.

insert into public.clinical_reference_values
  (condition, topic, item_key, band_min, band_max, min_inclusive, max_inclusive, value, unit, source, notes, sort_order)
values
${rows.map(line).join(",\n")}
on conflict (condition, topic, item_key) do nothing;

notify pgrst, 'reload schema';
`;
writeFileSync(new URL("../sql/042_add_carb_counting_reference_values.sql", import.meta.url), sql);
console.log(`wrote sql/042_add_carb_counting_reference_values.sql (${rows.length} rows)`);
