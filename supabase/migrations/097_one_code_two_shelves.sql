-- ============================================================
-- 559 Flawless — 097: one code, two shelves
--
-- The same physical bottle can live on the books twice: once as the retail row
-- a client buys at the counter (is_retail = true), and once as the back-bar row
-- used in the treatment room (is_retail = false, usually named "... (back bar)").
-- The barcode printed on it is the same, because it is the same bottle.
--
-- 040 made products.barcode unique across every product, so the second row
-- could never hold the code and the back bar had to be found by name. This
-- replaces that rule with the one the studio actually needs:
--
--   a barcode may be on at most ONE retail row and at most ONE non-retail row.
--
-- One unique index on (barcode, is_retail) says exactly that. 040's index was
-- not scoped by archived_at (an archived product still holds its code), and
-- neither is this one, so an archived retail row still blocks a second retail
-- row with the same code. The format check and the normalising trigger from
-- 040 are untouched.
--
-- A product flipped between retail and not is covered by the same index: if
-- the side it moves to already has a row with that code, the update fails with
-- 23505 on products_barcode_side_key, and the app says why.
--
-- product_id_for_barcode (040) now prefers the retail row when a code is on
-- both, which is the answer the till wants and the one it gave before (there
-- was only ever one row).
--
-- Order matters: the new index is built before the old one is dropped. The old
-- rule is strictly tighter, so the build cannot fail on existing data, and at
-- no moment is the column without a uniqueness guard.
--
-- No RLS change. Running this twice changes nothing.
-- ============================================================

create unique index if not exists products_barcode_side_key
  on public.products (barcode, is_retail)
  where barcode is not null;

drop index if exists public.products_barcode_key;

comment on index public.products_barcode_side_key is
  'One retail row and one non-retail row may share a barcode (the same bottle '
  'sold and used on the back bar). Two rows on the same side may not. 097.';

create or replace function public.product_id_for_barcode(p_code text)
returns bigint language sql stable set search_path = public as $$
  select id from public.products
  where barcode is not null
    and ltrim(barcode, '0') = ltrim(regexp_replace(coalesce(p_code, ''), '[^0-9]', '', 'g'), '0')
    and ltrim(regexp_replace(coalesce(p_code, ''), '[^0-9]', '', 'g'), '0') <> ''
    and archived_at is null
  order by is_retail desc, id
  limit 1;
$$;

revoke all on function public.product_id_for_barcode(text) from public;
grant execute on function public.product_id_for_barcode(text) to authenticated;
