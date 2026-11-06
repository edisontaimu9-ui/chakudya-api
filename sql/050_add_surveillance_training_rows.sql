
-- 050: record-level, de-identified rows for the ML laboratory's training sync (GET /surveillance/training-export).
-- Run in the Supabase SQL editor after 037. Read-only: it returns the same coarse columns that 037 already stores
-- (month, district, region, sex, age band, setting, classified indicators). It never returns submission_id, source,
-- created_at or any raw measurement (none are stored). The Worker applies the minimum-group-size rule before anything
-- leaves, and drops the row id. Paged by key (id) so a long export stays correct while new records arrive.

create or replace function surveillance_training_rows(
  p_from  date,
  p_to    date,
  p_group text,
  p_after bigint default 0,
  p_limit integer default 900
)
returns table (id bigint, observed_month date, district text, region text, sex text, age_band text, setting text, indicators jsonb)
language sql
stable
as $$
  select r.id, r.observed_month, r.district, r.region, r.sex, r.age_band, r.setting, r.indicators
  from surveillance_records r
  where r.observed_month >= p_from
    and r.observed_month <= p_to
    and r.population_group = p_group
    and r.id > coalesce(p_after, 0)
  order by r.id
  limit least(greatest(coalesce(p_limit, 900), 1), 1000);
$$;

revoke all on function surveillance_training_rows(date, date, text, bigint, integer) from public, anon, authenticated;
grant execute on function surveillance_training_rows(date, date, text, bigint, integer) to service_role;
