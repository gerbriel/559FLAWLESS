-- ============================================================
-- 559 Flawless — 096: the line on the label
--
-- A Rhonda Allison bottle says two things about itself besides its name: what
-- kind of product it is (a toner, a serum) and which line it belongs to (Pro
-- Youth, Hyperpigmentation Solutions, Acne Remedies, Skin Rehab, Sun Reflect,
-- Pro Series, Nude Therapies, Eye Collection). The first is already
-- products.category_id. The second had nowhere to live, so the owner could not
-- pull up "everything in Acne Remedies" on the Inventory screen.
--
-- products.product_line is plain text rather than a table of lines with a
-- foreign key. A line is a label the brand prints, it belongs to one brand,
-- and the studio stocks a handful; the editor offers the lines already in use
-- as suggestions, which keeps the spelling consistent without a screen for
-- managing lines. If lines ever need their own description or ordering, that
-- is the moment for a table.
--
-- Null means "no line set", which is what every existing product starts as.
-- The check refuses an empty or whitespace-only string (that is null spelled
-- badly, and would show as a blank option in the picker) and anything over 60
-- characters. The app trims before it writes; the check is what makes it true.
--
-- The index serves the Inventory filter and the sort by line.
--
-- No RLS change: the column sits on products, and the existing products
-- policies (staff update, manager insert, 021) already govern who may set it.
--
-- Running this twice changes nothing.
-- ============================================================

alter table public.products
  add column if not exists product_line text;

alter table public.products drop constraint if exists products_product_line_shape;
alter table public.products
  add constraint products_product_line_shape
  check (product_line is null or length(btrim(product_line)) between 1 and 60);

create index if not exists products_product_line_idx
  on public.products (product_line);

comment on column public.products.product_line is
  'The brand''s product line, e.g. Pro Youth or Acne Remedies. Free text, null when not set. Added in 096.';
