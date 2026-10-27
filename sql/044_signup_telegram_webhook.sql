-- 044: Telegram notice for every new developer sign-up.
-- A new row in auth.users calls the Worker's POST /hooks/signup, which sends one Telegram message
-- (sign-up method and whether the address is confirmed; never the email or user id).
--
-- BEFORE RUNNING: replace the placeholder below.
--   <SIGNUP_WEBHOOK_SECRET>  any long random string; set the SAME value as the Worker secret
--                            SIGNUP_WEBHOOK_SECRET in Cloudflare (npx wrangler secret put SIGNUP_WEBHOOK_SECRET).
-- Do not commit the real secret to git.
--
-- The trigger never blocks or fails a sign-up: net.http_post is asynchronous and any error is swallowed.

create extension if not exists pg_net with schema extensions;

create or replace function public.notify_new_signup()
returns trigger
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  begin
    perform net.http_post(
      url     := 'https://chakudya-api.edisontaimu9.workers.dev/hooks/signup',
      headers := jsonb_build_object(
                   'Content-Type', 'application/json',
                   'x-webhook-secret', '<SIGNUP_WEBHOOK_SECRET>'),
      body    := jsonb_build_object(
                   'type', 'INSERT',
                   'schema', 'auth',
                   'table', 'users',
                   'record', jsonb_build_object(
                     'id', new.id,
                     'raw_app_meta_data', jsonb_build_object('provider', new.raw_app_meta_data ->> 'provider'),
                     'email_confirmed_at', new.email_confirmed_at)
                 )
    );
  exception when others then
    null; -- a notification problem must never stop a sign-up
  end;
  return new;
end;
$$;

drop trigger if exists signup_telegram_notify on auth.users;
create trigger signup_telegram_notify
  after insert on auth.users
  for each row execute function public.notify_new_signup();
