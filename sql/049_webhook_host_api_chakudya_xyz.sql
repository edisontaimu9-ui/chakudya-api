-- 049: point the database webhooks at the custom API domain.
-- The sign-up notification (public.notify_new_signup) and the RAG upload notification (public.rag_notify_new_upload) call the Worker with pg_net.
-- They were created with the workers.dev address. This swaps the host inside the LIVE function bodies, so the webhook secrets already in them are
-- kept (they are not in this file). Safe to run twice. Run it in the Supabase SQL editor once https://api.chakudya.xyz answers.
do $$
declare
  def text;
begin
  for def in
    select pg_get_functiondef(p.oid)
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('notify_new_signup', 'rag_notify_new_upload')
      and pg_get_functiondef(p.oid) like '%https://chakudya-api.edisontaimu9.workers.dev%'
  loop
    execute replace(def, 'https://chakudya-api.edisontaimu9.workers.dev', 'https://api.chakudya.xyz');
  end loop;
end
$$;

-- Check (shows which host each function uses; the secret is not shown).
select p.proname,
       pg_get_functiondef(p.oid) like '%https://api.chakudya.xyz%' as uses_new_host,
       pg_get_functiondef(p.oid) like '%edisontaimu9.workers.dev%' as still_uses_old_host
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname in ('notify_new_signup', 'rag_notify_new_upload');
