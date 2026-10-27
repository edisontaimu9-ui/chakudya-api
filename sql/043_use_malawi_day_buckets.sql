-- 043: group daily statistics by Malawi's calendar day (CAT, Africa/Blantyre, UTC+2) instead of the UTC day.
-- Affects the `day` bucket only (route_usage: calls, errors, latency buckets; upstream_failures).
-- Every timestamp column in the database stays timestamptz / UTC; nothing is converted or rewritten.
-- Rows written before this migration keep their UTC-day label (counts are per day, so they cannot be re-split);
-- the changeover day is therefore up to 2 hours off at its edges. Run in the Supabase SQL editor, after 032, 035 and 036.
-- The Worker still calls both functions with the same arguments, so no other change is needed.

create or replace function bump_route_usage(p_method text, p_route text, p_error boolean, p_ms integer)
returns void
language sql
as $$
  insert into route_usage (day, method, route, calls, errors, total_ms,
                           ms_le_50, ms_le_100, ms_le_250, ms_le_500, ms_le_1000, ms_le_2500, ms_le_5000, ms_gt_5000)
  values ((now() at time zone 'Africa/Blantyre')::date, p_method, p_route, 1,
          case when p_error then 1 else 0 end, greatest(p_ms, 0),
          case when p_ms <= 50 then 1 else 0 end,
          case when p_ms > 50   and p_ms <= 100  then 1 else 0 end,
          case when p_ms > 100  and p_ms <= 250  then 1 else 0 end,
          case when p_ms > 250  and p_ms <= 500  then 1 else 0 end,
          case when p_ms > 500  and p_ms <= 1000 then 1 else 0 end,
          case when p_ms > 1000 and p_ms <= 2500 then 1 else 0 end,
          case when p_ms > 2500 and p_ms <= 5000 then 1 else 0 end,
          case when p_ms > 5000 then 1 else 0 end)
  on conflict (day, method, route) do update
    set calls      = route_usage.calls + 1,
        errors     = route_usage.errors + case when p_error then 1 else 0 end,
        total_ms   = route_usage.total_ms + greatest(p_ms, 0),
        ms_le_50   = route_usage.ms_le_50   + excluded.ms_le_50,
        ms_le_100  = route_usage.ms_le_100  + excluded.ms_le_100,
        ms_le_250  = route_usage.ms_le_250  + excluded.ms_le_250,
        ms_le_500  = route_usage.ms_le_500  + excluded.ms_le_500,
        ms_le_1000 = route_usage.ms_le_1000 + excluded.ms_le_1000,
        ms_le_2500 = route_usage.ms_le_2500 + excluded.ms_le_2500,
        ms_le_5000 = route_usage.ms_le_5000 + excluded.ms_le_5000,
        ms_gt_5000 = route_usage.ms_gt_5000 + excluded.ms_gt_5000;
$$;

create or replace function bump_upstream_failure(p_service text)
returns void
language sql
as $$
  insert into upstream_failures (day, service, failures)
  values ((now() at time zone 'Africa/Blantyre')::date, p_service, 1)
  on conflict (day, service) do update
    set failures = upstream_failures.failures + 1;
$$;

-- To read "the last 7 Malawi days" by hand, use this instead of current_date (Supabase sessions run in UTC):
--   select * from upstream_failures where day >= (now() at time zone 'Africa/Blantyre')::date - 6 order by day desc, service;
