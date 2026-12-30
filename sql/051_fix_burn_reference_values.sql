-- 051: two corrections to the burns reference rows seeded by sql/039. Safe to re-run.
-- Run in the Supabase SQL editor.

-- Nitrogen balance: obligatory losses (4 g N/day) are subtracted, not added.
update public.clinical_reference_values
set value = value || '{"constant_g": -4, "formula_text": "Nitrogen Balance = (protein_intake_g / 6.25) - (UUN_g / 0.8) - 4"}'::jsonb,
    updated_at = now()
where condition = 'burns' and topic = 'nitrogen_balance' and item_key = 'formula';

-- The standard adult carbohydrate figure is per kg of body weight.
update public.clinical_reference_values
set notes = 'standard_adult_g_per_day is in g/kg/day.', updated_at = now()
where condition = 'burns' and topic = 'glycemic' and item_key = 'targets';
