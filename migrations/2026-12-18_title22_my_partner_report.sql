-- Title22 -- a trainer's own partner report (for the trainer dashboard).
--
-- title22_partner_report() is for the app owner and shows every partner. This
-- one shows ONE partner: the caller's own code, found the same way the class
-- link finds it (title22_my_trainer_code()). A signed-in trainer can never ask
-- for anyone else's numbers: there is no argument to pass.
--
-- What it returns, and what it never does:
--   * Students: sign-up date and a status word only (trial / paying /
--     classroom / trial ended / signed up). No name, no email, no user id.
--   * Commission: list price x the partner's rate on subscriptions that are
--     active in OUR table right now. It is an ESTIMATE, not Stripe, and the
--     note in the result says so. Nothing here moves money.
--   * Payouts: the month, the amount, the method and the date paid. The
--     owner's private note on a payout is not returned.
--
-- Run in the Title22 app project's SQL editor (never the nwlhs project).
-- Safe to run twice (create or replace). Reads only.

create or replace function public.title22_my_partner_report()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid  uuid := auth.uid();
  v_code text;
  v_t    public.title22_trainers;
  result jsonb;
begin
  if v_uid is null then
    return jsonb_build_object('has_code', false, 'reason', 'not_signed_in');
  end if;

  v_code := public.title22_my_trainer_code();
  if v_code is null then
    return jsonb_build_object('has_code', false, 'reason', 'no_code');
  end if;

  select * into v_t from public.title22_trainers t where t.code = v_code;
  if v_t.id is null then
    return jsonb_build_object('has_code', false, 'reason', 'no_code');
  end if;

  with
  subs as (
    select distinct on (s.user_id, s.stripe_subscription_id)
           s.user_id, s.status,
           case
             when lower(replace(replace(trim(s.plan),'_','-'),' ','-')) in ('multi','multi-home','multihome') then 'multi'
             else lower(trim(s.plan))
           end as plan
      from public.subscriptions s
  ),
  paying as (
    select distinct on (user_id) user_id, plan,
           case plan when 'lite' then 29 when 'multi' then 79 when 'starter' then 49
                     when 'pro' then 79 when 'specialist' then 149 end as list_usd
      from subs
     where status = 'active'
       and plan in ('lite','multi','starter','pro','specialist','agency')
     order by user_id,
              case plan when 'specialist' then 149 when 'multi' then 79 when 'pro' then 79
                        when 'starter' then 49 when 'lite' then 29 else 0 end desc
  ),
  referred as (
    select p.id, p.created_at,
           pay.list_usd,
           case
             when pay.user_id is not null then 'paying'
             when p.title22_plan = 'edu' then 'classroom'
             when p.title22_plan = 'trial' and p.title22_trial_ends_at > now() then 'trial'
             when p.title22_plan = 'trial' then 'trial ended'
             else 'signed up'
           end as status
      from public.profiles p
      left join paying pay on pay.user_id = p.id
     where p.referred_by = v_t.code
       and p.id <> v_uid
  )
  select jsonb_build_object(
    'has_code', true,
    'as_of', now(),
    'code', v_t.code,
    'name', v_t.name,
    'active', v_t.active,
    'commission_rate', v_t.commission_rate,
    'trial_days', v_t.trial_days,
    'signups',  (select count(*) from referred),
    'trials',   (select count(*) from referred where status = 'trial'),
    'paying',   (select count(*) from referred where status = 'paying'),
    'unpriced', (select count(*) from referred where status = 'paying' and list_usd is null),
    'monthly_list_usd', (select coalesce(sum(list_usd), 0) from referred where status = 'paying'),
    'commission_month_usd',
        round((select coalesce(sum(list_usd), 0) from referred where status = 'paying')
              * v_t.commission_rate, 2),
    'paid_out_usd', round((select coalesce(sum(x.amount_cents), 0)
                             from public.title22_partner_payouts x
                            where x.trainer_id = v_t.id) / 100.0, 2),
    'note', 'An estimate: list price x your rate, on subscriptions active in Title22 right now. It is not an invoice and not a promise of payment. Payouts are recorded by Title22 each month.',
    'students', coalesce((
        select jsonb_agg(jsonb_build_object('signed_up', r.created_at, 'status', r.status)
                         order by r.created_at desc)
          from (select * from referred order by created_at desc limit 100) r), '[]'::jsonb),
    'payouts', coalesce((
        select jsonb_agg(jsonb_build_object('period', x.period,
                         'amount_usd', round(x.amount_cents / 100.0, 2),
                         'method', x.method, 'paid_at', x.paid_at)
                         order by x.period desc)
          from (select * from public.title22_partner_payouts x
                 where x.trainer_id = v_t.id order by x.period desc limit 24) x), '[]'::jsonb)
  ) into result;

  return result;
end;
$$;

revoke all on function public.title22_my_partner_report() from public, anon;
grant execute on function public.title22_my_partner_report() to authenticated;

-- Check after running: one row, true.
-- select to_regproc('public.title22_my_partner_report') is not null as my_report_ready;
