-- 047: send the sign-up webhook with the address, and also when an address becomes confirmed.
-- Replaces the function from sql/044. The Worker uses this for two things:
--   * the Telegram "new developer" notice (INSERT only, no address is ever sent to Telegram), and
--   * the welcome email (src/welcomeEmail.js), sent as soon as the account is created (the INSERT), whether or not the
--     address is confirmed. The later confirmation UPDATE is ignored by the Worker, so no second email is sent.
--
-- BEFORE RUNNING: replace the placeholder below.
--   <SIGNUP_WEBHOOK_SECRET>  the SAME value you used in sql/044 and set as the Worker secret SIGNUP_WEBHOOK_SECRET.
--                            To read it back from the old function: select prosrc from pg_proc where proname = 'notify_new_signup';
-- Do not commit the real secret to git.
--
-- The trigger never blocks or fails a sign-up or a confirmation: net.http_post is asynchronous and any error is swallowed.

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
                   'type', TG_OP,
                   'schema', 'auth',
                   'table', 'users',
                   'old_record', case when TG_OP = 'UPDATE'
                                      then jsonb_build_object('email_confirmed_at', old.email_confirmed_at)
                                      else null end,
                   'record', jsonb_build_object(
                     'id', new.id,
                     'email', new.email,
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

-- Fire on a new user (Telegram notice, and the welcome email for already-confirmed sign-ups)...
drop trigger if exists signup_telegram_notify on auth.users;
create trigger signup_telegram_notify
  after insert on auth.users
  for each row execute function public.notify_new_signup();

-- ...and when an address becomes confirmed (welcome email for email sign-ups).
drop trigger if exists signup_confirmed_notify on auth.users;
create trigger signup_confirmed_notify
  after update of email_confirmed_at on auth.users
  for each row
  when (old.email_confirmed_at is null and new.email_confirmed_at is not null)
  execute function public.notify_new_signup();
