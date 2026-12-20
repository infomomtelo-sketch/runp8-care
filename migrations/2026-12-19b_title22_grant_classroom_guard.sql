-- Title22 -- the manual "Grant classroom access" now refuses a paying account.
--
-- Before: it set title22_plan = 'edu' on whatever email you typed, even an
-- account on a paid plan, which silently took that plan away.
-- Now: it grants only a free-trial (or free) account. It tells you why when it
-- does not:
--   no_account  no account has that email
--   already     it is already a Classroom account
--   has_plan    the account pays (or has a paid plan): nothing is changed
--   granted     done
-- It still does NOT create a trainer code or a page. Create the code on the
-- Partners tab after granting.
--
-- Run in the Supabase project the Title22 app connects to (the one named
-- ecrenta in your dashboard). Safe to run twice: it replaces one function.

drop function if exists public.title22_grant_classroom_account(text);

create function public.title22_grant_classroom_account(p_email text)
returns table(found boolean, profile_id uuid, reason text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id   uuid;
  v_plan text;
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and title22_is_partner_admin) then
    raise exception 'not authorized';
  end if;

  select u.id into v_id from auth.users u where lower(u.email) = lower(trim(p_email)) limit 1;
  if v_id is null then
    return query select false, null::uuid, 'no_account'::text;
    return;
  end if;

  select p.title22_plan into v_plan from public.profiles p where p.id = v_id;
  if not found then
    return query select false, null::uuid, 'no_account'::text;
    return;
  end if;
  if coalesce(v_plan, '') = 'edu' then
    return query select true, v_id, 'already'::text;
    return;
  end if;
  if coalesce(v_plan, 'trial') not in ('trial', 'free') then
    return query select true, v_id, 'has_plan'::text;
    return;
  end if;

  update public.profiles
     set title22_plan = 'edu', title22_plan_expires_at = null
   where id = v_id;

  return query select true, v_id, 'granted'::text;
end;
$$;

revoke all on function public.title22_grant_classroom_account(text) from public, anon;
grant execute on function public.title22_grant_classroom_account(text) to authenticated;
