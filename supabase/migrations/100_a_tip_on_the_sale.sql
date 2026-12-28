-- ============================================================
-- 559 Flawless — 100: a tip on the sale
--
-- A tip is money the client hands the provider, not something the studio
-- sold. Until now the only way to ring one up was a custom amount, which
-- counted it as product revenue and tied it to nobody.
--
-- This gives tips their own book:
--   * public.tips, one row per tip: how much, who earned it, which sale it
--     rode on, how it was paid. Never taxed, never in orders or payments, so
--     no revenue figure, balance or commission ever sees it.
--   * till_tickets carries the tip while a card payment is awaited, and
--     settle_till_ticket() writes the tips row when Stripe says the money
--     moved. A sale that is cancelled or lapses leaves no tip behind.
--
-- Front desk and up read every tip; a provider reads their own. Only the
-- service role writes (the sale route and the settle function), the same
-- rule as till_tickets.
--
-- Safe to run twice.
-- ============================================================

-- ── 1. The tips book ─────────────────────────────────────────
create table if not exists public.tips (
  id                        bigserial primary key,
  amount_cents              int not null check (amount_cents > 0),
  -- Who earned it. Null only if that person's profile is later removed.
  provider_id               uuid references public.profiles(id) on delete set null,
  client_id                 uuid references public.profiles(id) on delete set null,
  guest_name                text,
  appointment_id            uuid references public.appointments(id) on delete set null,
  order_id                  bigint references public.orders(id) on delete set null,
  -- One tip per card ticket, so a retried webhook cannot write it twice.
  till_ticket_id            bigint unique references public.till_tickets(id) on delete set null,
  method                    text not null,
  stripe_payment_intent_id  text,
  taken_by                  uuid references public.profiles(id) on delete set null,
  received_at               timestamptz not null default now(),
  note                      text
);

comment on table public.tips is
  'Tips taken at the till (100). Apart from orders and payments on purpose: a tip is not revenue, '
  'is never taxed and never settles a balance. Written by the sale route and settle_till_ticket().';

create index if not exists tips_provider_idx on public.tips (provider_id, received_at desc);
create index if not exists tips_received_idx on public.tips (received_at desc);
create index if not exists tips_order_idx on public.tips (order_id);
create index if not exists tips_appointment_idx on public.tips (appointment_id);

alter table public.tips enable row level security;

drop policy if exists "front desk reads tips" on public.tips;
create policy "front desk reads tips" on public.tips
  for select to authenticated using (public.is_front_desk());

drop policy if exists "provider reads own tips" on public.tips;
create policy "provider reads own tips" on public.tips
  for select to authenticated using (provider_id = auth.uid());

revoke all on public.tips from anon;
revoke insert, update, delete on public.tips from authenticated;

-- ── 2. The tip riding on a card ticket ───────────────────────
alter table public.till_tickets
  add column if not exists tip_cents int not null default 0;
alter table public.till_tickets
  add column if not exists tip_provider_id uuid references public.profiles(id) on delete set null;

alter table public.till_tickets drop constraint if exists till_tickets_tip_within_amount;
alter table public.till_tickets
  add constraint till_tickets_tip_within_amount check (tip_cents >= 0 and tip_cents <= amount_cents);

comment on column public.till_tickets.tip_cents is
  'The part of amount_cents that is a tip (100). settle_till_ticket() writes it to public.tips once paid.';

-- ── 3. Settle, with the tip ──────────────────────────────────
-- 090's function, unchanged except for the tip block before the overpaid
-- check: order first, then the visit, then the tip, then anything left over
-- is parked as overpaid exactly as before.
create or replace function public.settle_till_ticket(
  p_ticket         bigint,
  p_payment_intent text,
  p_charge         text,
  p_paid_at        timestamptz
) returns boolean language plpgsql volatile security definer set search_path = public as $$
declare
  t          public.till_tickets%rowtype;
  appt       record;
  ord        record;
  owed       int := 0;
  order_due  int := 0;
  recorded   int := 0;
  tip_take   int := 0;
  revive     boolean := false;
  short      text;
  note_parts text[] := '{}';
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'settle_till_ticket is for the service role only' using errcode = '42501';
  end if;

  select * into t from public.till_tickets where id = p_ticket for update;
  if not found then
    return false;
  end if;
  -- Paid already (a retry), or called off by staff.
  if t.status not in ('awaiting', 'expired') then
    return false;
  end if;

  -- The order first, so the visit's share is what is left of the payment.
  -- pending_payment is the waiting sale; cancelled comes back only for an
  -- expired ticket (never the undo path, where the ticket is awaiting).
  if t.order_id is not null then
    select o.id, o.client_id, o.total_cents, o.status
      into ord
      from public.orders o
     where o.id = t.order_id
     for update;
    if found and (ord.status = 'pending_payment' or (ord.status = 'cancelled' and t.status = 'expired')) then
      revive := true;
      order_due := ord.total_cents;
    end if;
  end if;

  -- The visit: what it still owes now, the balance route's arithmetic,
  -- capped at what Stripe took less the order's share.
  if t.appointment_id is not null then
    select a.id, a.client_id, a.total_cents, a.status
      into appt
      from public.appointments a
     where a.id = t.appointment_id
     for update;
    if found and appt.status not in ('cancelled', 'no_show') then
      select greatest(appt.total_cents - coalesce(sum(p.amount_cents), 0), 0)::int
        into owed
        from public.payments p
       where p.appointment_id = appt.id
         and p.status = 'succeeded';
      owed := least(owed, greatest(t.amount_cents - order_due, 0));
      if owed > 0 then
        insert into public.payments
          (amount_cents, method, kind, appointment_id, client_id, status,
           stripe_payment_intent_id, stripe_charge_id, processed_by, note)
        values
          (owed, 'card', 'service', appt.id, appt.client_id, 'succeeded',
           p_payment_intent, p_charge, t.created_by, 'Paid by card through Stripe at the till');
        recorded := recorded + owed;
      end if;
    end if;
  end if;

  if revive then
    -- Stock is not held while a ticket waits; say which bottles were short.
    select string_agg(format('%s (%s wanted, %s on the shelf)', i.name_snapshot, i.qty,
                             public.stock_on_hand(i.product_id)), ', ')
      into short
      from public.order_items i
     where i.order_id = ord.id
       and i.product_id is not null
       and public.stock_on_hand(i.product_id) < i.qty;
    if short is not null then
      note_parts := note_parts || ('Stock short when paid: ' || short || '.');
    end if;

    -- Only this transition takes stock (021), so it happens once.
    update public.orders
       set status = 'completed',
           paid_at = coalesce(p_paid_at, now()),
           payment_method = 'card',
           stripe_payment_intent_id = p_payment_intent
     where id = ord.id;
    if order_due > 0 then
      insert into public.payments
        (amount_cents, method, kind, order_id, client_id, status,
         stripe_payment_intent_id, stripe_charge_id, processed_by, note)
      values
        (order_due, 'card', 'product', ord.id, ord.client_id, 'succeeded',
         p_payment_intent, p_charge, t.created_by, 'Paid by card through Stripe at the till');
      recorded := recorded + order_due;
    end if;

    -- The deal is used now that the sale is paid, not when it was rung up.
    if t.multibuy_discount_cents > 0 then
      insert into public.promotion_redemptions
        (promotion_id, promotion_name, client_id, order_id, discount_cents)
      values
        (t.multibuy_promotion_id, coalesce(t.multibuy_promotion_name, 'Promotion'), ord.client_id,
         ord.id, t.multibuy_discount_cents);
    end if;
  end if;

  -- The tip rung up with the sale (100): what is left of the payment once
  -- the order and the visit have theirs, never more than was typed. It goes
  -- on the tips book, not the payments ledger, so it is never revenue.
  if t.tip_cents > 0 then
    tip_take := least(t.tip_cents, greatest(t.amount_cents - recorded, 0));
    if tip_take > 0 then
      insert into public.tips
        (amount_cents, provider_id, client_id, guest_name, appointment_id, order_id,
         till_ticket_id, method, stripe_payment_intent_id, taken_by, received_at)
      values
        (tip_take, t.tip_provider_id, t.client_id, t.guest_name, t.appointment_id, t.order_id,
         t.id, 'card', p_payment_intent, t.created_by, coalesce(p_paid_at, now()))
      on conflict (till_ticket_id) do nothing;
      recorded := recorded + tip_take;
    end if;
  end if;

  -- More came in than anything was owed for: park the difference where
  -- staff see it, for a refund.
  if recorded < t.amount_cents then
    note_parts := note_parts || ('Recorded ' || recorded || ' of ' || t.amount_cents ||
                                 ' cents; the rest was already paid another way.');
    insert into public.stripe_unmatched_payments
      (stripe_payment_intent_id, kind, stripe_charge_id, amount_cents, description, paid_at, reason)
    values
      (p_payment_intent, 'overpaid', p_charge, t.amount_cents - recorded,
       'Sale #' || t.id || ' was paid more than it owed. Refund the difference in Stripe.',
       coalesce(p_paid_at, now()), 'overpaid')
    on conflict (stripe_payment_intent_id, kind) do nothing;
  end if;

  update public.till_tickets
     set status = 'paid',
         stripe_payment_intent_id = p_payment_intent,
         stripe_charge_id = p_charge,
         paid_at = coalesce(p_paid_at, now()),
         note = case
                  when cardinality(note_parts) > 0
                    then concat_ws(' ', t.note, array_to_string(note_parts, ' '))
                  else t.note
                end
   where id = t.id;

  return true;
end;
$$;

revoke all on function public.settle_till_ticket(bigint, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.settle_till_ticket(bigint, text, text, timestamptz) to service_role;
