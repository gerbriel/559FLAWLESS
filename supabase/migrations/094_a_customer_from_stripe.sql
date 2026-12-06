-- ============================================================
-- 559 Flawless — 094: a customer from Stripe
--
-- 091 went one way: a client who pays gets one Stripe customer, made by us,
-- carrying metadata.client_id. The studio also works the other way round. The
-- owner adds somebody in the Stripe dashboard or the Stripe app (a card on
-- file at the counter, an invoice sent from a phone) and that person never
-- reaches the client list, because nothing here was listening.
--
-- From here a Stripe customer we did not make becomes a client the studio can
-- see (src/lib/stripe-client-import.ts, fed by the customer.created and
-- customer.updated webhooks and by "Import from Stripe" on the Not signed up
-- list). Where it matches a client account by email, the account takes the
-- customer id. Where it does not, it becomes a stub (051), source 'stripe',
-- and the stub holds the id:
--
--   client_stubs.stripe_customer_id   unique where set, so the webhook and an
--                                     import running at the same moment
--                                     cannot make two stubs for one customer
--
-- ── Who may write it ────────────────────────────────────────
--
-- Front desk writes client_stubs (051's policy). Letting front desk point a
-- stub at an arbitrary customer would, at claim time below, hand that
-- customer's saved cards to whoever accepts the invitation. So the same rule
-- as 091/092 on profiles: a trigger refuses any insert that sets it, or update
-- that changes it, unless the request is the service role, or there is no
-- JWT role and no user at all (a migration, the SQL editor). NOT security
-- definer, for the reason 091 gives. Raises 42501.
--
-- ── The id follows the person ───────────────────────────────
--
-- claim_client_stub (051) now also carries the stub's customer onto the
-- profile, when the profile has none and no other profile holds it. The
-- profile column is guarded by 091/092's trigger, which reads auth.role()
-- from the request, not current_user, so it is satisfied by the one caller
-- this function has: the invitation accept route, with the service role
-- (051 grants execute to service_role only). The carry is a best effort in
-- its own subtransaction: if the guard ever refuses (42501), or a concurrent
-- writer took the id (23505), the claim still completes and the id stays on
-- the claimed stub, where staff can still see it. A claim is the end of a
-- signup and must not fail over a payment detail.
--
-- merge_client_accounts (074) moves claimed stubs to the survivor, but by then
-- each stub's id has already been carried (or not) at claim time, onto the
-- loser's profile. Moving a profile's customer between two accounts is a
-- separate decision with saved cards behind it, so 074 is left as it is.
--
-- Idempotent: safe to run twice.
-- ============================================================

alter table public.client_stubs
  add column if not exists stripe_customer_id text;

create unique index if not exists client_stubs_stripe_customer_id_key
  on public.client_stubs (stripe_customer_id)
  where stripe_customer_id is not null;

comment on column public.client_stubs.stripe_customer_id is
  'The Stripe customer this contact was added from (094). Set by the service '
  'role only; carried onto the profile when the stub is claimed.';

alter table public.client_stubs drop constraint if exists client_stubs_source_known;
alter table public.client_stubs
  add constraint client_stubs_source_known
  check (source in ('manual', 'import', 'walk_in', 'stripe'));

-- ── Only the service role sets it ────────────────────────────
create or replace function public.guard_client_stub_stripe_customer()
returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if new.stripe_customer_id is null then
      return new;
    end if;
  elsif new.stripe_customer_id is not distinct from old.stripe_customer_id then
    return new;
  end if;

  if auth.role() = 'service_role' then
    return new;
  end if;
  if auth.role() is null and auth.uid() is null then
    return new;
  end if;

  raise exception 'Only the service role can set a Stripe customer'
    using errcode = '42501';
end;
$$;

revoke all on function public.guard_client_stub_stripe_customer() from public, anon, authenticated;

drop trigger if exists client_stubs_guard_stripe_customer on public.client_stubs;
create trigger client_stubs_guard_stripe_customer
  before insert or update of stripe_customer_id on public.client_stubs
  for each row execute function public.guard_client_stub_stripe_customer();

-- ── Claiming carries the customer ────────────────────────────
-- 051's function, unchanged except for the block marked 094.
create or replace function public.claim_client_stub(
  p_stub bigint,
  p_profile uuid
) returns bigint language plpgsql security definer set search_path = public as $$
declare
  stub record;
begin
  select * into stub from public.client_stubs where id = p_stub for update;
  if not found then
    return null;
  end if;

  if stub.claimed_by is not null then
    -- Already claimed by this person: nothing to do. Claimed by somebody else:
    -- refuse, because that is two people being told they are the same one.
    if stub.claimed_by = p_profile then
      return stub.id;
    end if;
    raise exception 'That client has already been claimed by another account';
  end if;

  update public.profiles p
  set first_name = coalesce(nullif(btrim(p.first_name), ''), stub.first_name),
      last_name  = coalesce(nullif(btrim(p.last_name), ''),  stub.last_name),
      phone      = coalesce(nullif(btrim(p.phone), ''),      stub.phone)
  where p.id = p_profile;

  -- 094: the Stripe customer the stub was added from becomes the profile's,
  -- when the profile has none and nobody else holds it. Best effort.
  if stub.stripe_customer_id is not null then
    begin
      update public.profiles p
      set stripe_customer_id = stub.stripe_customer_id
      where p.id = p_profile
        and p.role = 'client'
        and p.stripe_customer_id is null
        and not exists (
          select 1 from public.profiles q
          where q.stripe_customer_id = stub.stripe_customer_id
        );
    exception
      when insufficient_privilege or unique_violation then
        null;
    end;
  end if;

  update public.client_stubs
  set claimed_by = p_profile, claimed_at = now()
  where id = p_stub;

  return p_stub;
end;
$$;

revoke all on function public.claim_client_stub(bigint, uuid) from public, anon, authenticated;
grant execute on function public.claim_client_stub(bigint, uuid) to service_role;
