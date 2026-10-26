// Rebuilds sql/039_add_clinical_reference_values.sql from scripts/burn_reference_seed.json.
// Run: node scripts/build_burn_reference_sql.mjs
import { readFileSync, writeFileSync } from "node:fs";

const rows = JSON.parse(readFileSync(new URL("./burn_reference_seed.json", import.meta.url), "utf8"));
const q = (s) => (s === null || s === undefined ? "null" : `$q$${s}$q$`);
const n = (x) => (x === null || x === undefined ? "null" : String(x));
const line = (r) =>
  `('${r.condition}', '${r.topic}', '${r.item_key}', ${n(r.band_min)}, ${n(r.band_max)}, ${r.min_inclusive}, ${r.max_inclusive}, ` +
  `$q$${JSON.stringify(r.value)}$q$::jsonb, ${q(r.unit)}, ${q(r.source)}, ${q(r.notes)}, ${r.sort_order})`;

const sql = `-- 039: clinical reference values (the numbers, bands and texts behind the condition calculators), seeded with burns.
-- Run in the Supabase SQL editor. Safe to re-run: rows that already exist are left alone, so edits you make in the table survive.
-- To put one row back to its seed value, delete that row and run this file again.
--
-- Generated from scripts/burn_reference_seed.json by scripts/build_burn_reference_sql.mjs. Do not edit the INSERT block by hand;
-- change the JSON and rebuild, or edit the rows in Supabase.
--
-- Used by POST /burns/* (src/burnNutrition.js). The formulas stay in code; every coefficient, cut-off, dose and reference text is read from here.
-- Later conditions (refeeding, stress factors and so on) use the same table with a different 'condition'.
--
-- Band columns: a row applies to a value x when x is above band_min and below band_max, with min_inclusive / max_inclusive saying whether
-- the end itself counts. A null end is open. Rows without a band are constants.

create table if not exists public.clinical_reference_values (
  id bigint generated always as identity primary key,
  condition text not null,
  topic text not null,
  item_key text not null,
  band_min numeric,
  band_max numeric,
  min_inclusive boolean not null default true,
  max_inclusive boolean not null default false,
  value jsonb not null,
  unit text,
  source text not null,
  notes text,
  sort_order integer not null default 0,
  active boolean not null default true,
  updated_at timestamptz not null default now(),
  unique (condition, topic, item_key)
);

create index if not exists clinical_reference_values_condition_idx on public.clinical_reference_values (condition, active);

comment on table public.clinical_reference_values is
  'Reference values behind the condition-specific calculators (condition = burns, ...). value holds the numbers or text; band_min/band_max with the inclusive flags select a row by patient value. Read by POST /burns/* and GET /burns/reference.';

alter table public.clinical_reference_values enable row level security;

insert into public.clinical_reference_values
  (condition, topic, item_key, band_min, band_max, min_inclusive, max_inclusive, value, unit, source, notes, sort_order)
values
${rows.map(line).join(",\n")}
on conflict (condition, topic, item_key) do nothing;

-- Make PostgREST pick up the new table straight away.
notify pgrst, 'reload schema';
`;
writeFileSync(new URL("../sql/039_add_clinical_reference_values.sql", import.meta.url), sql);
console.log(`wrote sql/039_add_clinical_reference_values.sql (${rows.length} rows)`);
