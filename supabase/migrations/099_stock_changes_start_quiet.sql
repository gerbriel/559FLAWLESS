-- ============================================================
-- 559 Flawless — 099: stock changes start quiet
--
-- 098 let each staff member choose which kinds of notification they get, with
-- low stock off until someone asks for it. The owner wants the same for stock
-- changes ("Stock updated", "Stock count saved by", "Delivery saved by"): a
-- shelf being counted is not news to most of the team.
--
-- The default lives in one function, so this is the whole change. Anyone who
-- has already flipped the Stock changes switch keeps their choice, because a
-- preference row always wins over the default. Everyone else stops getting
-- them from the moment this runs; nothing already in a bell is removed.
--
-- Running this twice changes nothing.
-- ============================================================

create or replace function public.notification_default_enabled(p_category text)
returns boolean language sql immutable set search_path = public as $$
  select coalesce(p_category, 'other') not in ('low_stock', 'stock_changes');
$$;

comment on function public.notification_default_enabled(text) is
  'Whether a staff member gets a category when they have not chosen (098, 099). Off for low_stock and stock_changes, on for everything else.';
