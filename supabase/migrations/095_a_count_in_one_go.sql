-- ============================================================
-- 559 Flawless — 095: a count in one go
--
-- The Inventory page grew a "Scan to count" mode: staff scan every bottle on a
-- shelf like a grocery checkout, then save the whole tally at once. Saving it
-- through adjust_stock line by line would be correct for the stock and wrong
-- for the managers, because adjust_stock (032) sends every manager and admin a
-- "Stock updated" notification per call. A forty-product shelf count would be
-- forty bells.
--
-- apply_stock_count takes the whole tally, writes each line exactly as
-- adjust_stock does (product_stock moves, one inventory_log row with location,
-- balance_after and changed_by), and then sends ONE summary notification.
--
--   p_lines   jsonb array of {"product_id": <bigint>, "change": <numeric>}
--   p_reason  why: a count is 'count_correction', a delivery is 'received'.
--             'sold' and 'consumed' are refused; those are written by the till
--             and by completed appointments, never by a person counting.
--   p_note    stored on every log row, e.g. "Scan count 2026-12-06".
--
-- Returns
--   {"products": n, "changed": n, "units": n,
--    "applied": [{"product_id", "change", "balance_after"}],
--    "failed":  [{"product_id", "error"}]}
--
-- A line that cannot be applied (an unknown product, a malformed entry, the
-- same product twice) is reported in "failed" and the rest still land: each
-- line runs in its own subtransaction, so one bad line cannot take the count
-- with it and cannot leave half of itself behind either. A line whose change
-- is zero is counted as a product but writes nothing: a shelf that matched is
-- not a log row.
--
-- The staff check is adjust_stock's, word for word. 085's lesson applies from
-- the start: execute is revoked from public and anon and granted to
-- authenticated and service_role, so a null auth.uid() here really is the
-- service role or the SQL editor.
--
-- Running this twice changes nothing.
-- ============================================================

create or replace function public.apply_stock_count(
  p_lines  jsonb,
  p_reason public.stock_reason,
  p_note   text default null
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  actor_role   public.user_role;
  actor_name   text;
  loc          bigint;
  line         jsonb;
  pid          bigint;
  delta        numeric;
  new_balance  numeric;
  seen         bigint[] := '{}';
  applied      jsonb := '[]'::jsonb;
  failed       jsonb := '[]'::jsonb;
  n_products   int := 0;
  n_changed    int := 0;
  n_units      numeric := 0;
  title_text   text;
  body_text    text;
begin
  select role into actor_role from public.profiles where id = auth.uid();

  -- Identical to adjust_stock: auth.uid() is null only for the service role and
  -- the SQL editor (anon cannot execute this at all). An authenticated caller
  -- must be staff.
  if auth.uid() is not null and (actor_role is null or actor_role = 'client') then
    raise exception 'Only staff can adjust stock';
  end if;

  if p_reason in ('sold', 'consumed') then
    raise exception 'A count cannot record %', p_reason;
  end if;

  if p_lines is null or jsonb_typeof(p_lines) <> 'array' then
    raise exception 'Lines must be a JSON array';
  end if;

  if jsonb_array_length(p_lines) > 2000 then
    raise exception 'Too many lines in one count (% of 2000)', jsonb_array_length(p_lines);
  end if;

  loc := public.default_location_id();

  for line in select value from jsonb_array_elements(p_lines)
  loop
    pid := null;
    begin
      if jsonb_typeof(line) <> 'object'
         or jsonb_typeof(line -> 'product_id') <> 'number'
         or jsonb_typeof(line -> 'change') <> 'number' then
        raise exception 'Malformed line';
      end if;

      pid := (line ->> 'product_id')::bigint;
      delta := (line ->> 'change')::numeric;

      if pid = any (seen) then
        raise exception 'Product % appears twice in this count', pid;
      end if;
      seen := seen || pid;

      if not exists (select 1 from public.products where id = pid) then
        raise exception 'Unknown product %', pid;
      end if;

      if delta <> 0 then
        -- adjust_stock's write, minus its per-call notification.
        insert into public.product_stock (product_id, location_id, qty)
        values (pid, loc, 0)
        on conflict (product_id, location_id) do nothing;

        update public.product_stock
        set qty = qty + delta, updated_at = now()
        where product_id = pid and location_id = loc
        returning qty into new_balance;

        insert into public.inventory_log
          (product_id, location_id, change_qty, balance_after, reason, note, appointment_id, changed_by)
        values (pid, loc, delta, new_balance, p_reason, p_note, null, auth.uid());

        n_changed := n_changed + 1;
        n_units := n_units + delta;
        applied := applied || jsonb_build_object(
          'product_id', pid, 'change', delta, 'balance_after', new_balance);
      end if;

      -- Counted last, so a line that failed part way is not a product here.
      n_products := n_products + 1;
    exception when others then
      failed := failed || jsonb_build_object(
        'product_id', coalesce(to_jsonb(pid), line -> 'product_id', 'null'::jsonb),
        'error', sqlerrm);
    end;
  end loop;

  -- One bell for the whole count, and only for a person (the service role has
  -- nobody to name and adjust_stock does not notify for it either).
  if auth.uid() is not null and n_products > 0 then
    select trim(coalesce(first_name, '') || ' ' || coalesce(last_name, ''))
    into actor_name from public.profiles where id = auth.uid();
    actor_name := coalesce(nullif(actor_name, ''), 'Someone');

    if p_reason = 'received' then
      title_text := 'Delivery saved by ' || actor_name;
      body_text := n_products || case when n_products = 1 then ' product, ' else ' products, ' end
        || trim(to_char(n_units, 'FM999999990.##')) || ' units received.';
    else
      title_text := 'Stock count saved by ' || actor_name;
      body_text := n_products || case when n_products = 1 then ' product, ' else ' products, ' end
        || n_changed || ' changed.';
    end if;

    if jsonb_array_length(failed) > 0 then
      body_text := body_text || ' ' || jsonb_array_length(failed) || ' could not be saved.';
    end if;

    insert into public.notifications (user_id, type, title, body, link)
    select p.id, 'system', title_text, body_text, '/dashboard/inventory'
    from public.profiles p
    where p.role in ('manager', 'admin')
      and p.suspended_at is null
      and p.id <> auth.uid();
  end if;

  return jsonb_build_object(
    'products', n_products,
    'changed', n_changed,
    'units', n_units,
    'applied', applied,
    'failed', failed);
end;
$$;

comment on function public.apply_stock_count(jsonb, public.stock_reason, text) is
  'A whole scanned count or delivery in one call (095). Each line is written '
  'exactly as adjust_stock writes it; managers get one summary notification '
  'instead of one per product. Bad lines are reported, not fatal.';

revoke all on function public.apply_stock_count(jsonb, public.stock_reason, text) from public, anon;
grant execute on function public.apply_stock_count(jsonb, public.stock_reason, text) to authenticated, service_role;
