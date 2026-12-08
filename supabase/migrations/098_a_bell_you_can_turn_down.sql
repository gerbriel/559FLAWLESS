-- ============================================================
-- 559 Flawless — 098: a bell you can turn down
--
-- Every notification a staff member is sent lands in the bell, and since 072
-- in their inbox too. Some of it is the job (a new booking, a message from a
-- client) and some of it is somebody else's job: a provider does not need to
-- hear that the cleanser is down to two, every time it is. The owner asked for
-- each person to choose, and for low stock to be quiet unless someone asks
-- for it.
--
-- ── A category, worked out from the row ──────────────────────
--
-- About forty places in the migrations and a handful in the app insert into
-- `notifications`, and none of them say what kind of notice they are beyond a
-- `type` that is 'system' for half of them. Editing every one of those to pass
-- a category is forty chances to miss one. Instead a BEFORE trigger reads the
-- row itself (type first, then title and link) and writes `category`. Every
-- writer, SECURITY DEFINER function, route on the service role or a user on
-- PostgREST alike, goes through the same trigger, because a trigger does not
-- care who is inserting.
--
-- The rules live in one immutable function, notification_category(), so they
-- can be read in one place and tested on their own:
--
--   low_stock      inventory_low, or a title starting 'Low stock'
--   stock_changes  'Stock updated', 'Stock count saved', 'Delivery saved',
--                  and the retired inventory_approval type
--   messages       type message
--   forms          intake_flagged, consent_needed
--   bookings       appointment_* types and waitlist_offer, or a link into
--                  the calendar or an appointment
--   payments       type order, 'Card payment to record', membership billing,
--                  payment links, or a link into orders or the till
--   team           the time clock reminders, licence expiry, or a link into
--                  timesheets or the team page
--   other          everything else
--
-- ── Turning one off ──────────────────────────────────────────
--
-- staff_notification_prefs holds one row per person per category they have
-- touched. No row means the default, and the default is one function,
-- notification_default_enabled(): off for low_stock, on for everything else.
-- So low stock reaches nobody until a person turns it on, and nothing else
-- changes for anyone until they turn it off.
--
-- The same trigger, once the category is set, looks up the recipient. If they
-- are staff and that category is off for them, it returns NULL and the row is
-- never written: no bell, and the email mirror (072) never sees it, because
-- the mirror reads rows. A statement that writes one row per recipient
-- (notify_roles, the stock count summary, the till's card payment notice)
-- simply writes fewer rows. Skipping a row in a BEFORE trigger is not an
-- error.
--
-- Clients are never filtered here. What a client is sent is the studio's
-- decision, made under Client notifications, and this is not that page.
--
-- ── The one writer that reads its row back ───────────────────
--
-- deliver_notification (038, redeclared in 049) does `insert ... returning id
-- into new_notification` and stores the id on the queue row. A skipped insert
-- returns no row, so the id is NULL, which the column already allows. That
-- path only ever addresses clients (the queue is client reminders), so it is
-- never filtered in practice; if it ever addresses staff, the queue row still
-- closes as sent with no notification id, which is the truth. No app route
-- inserts with .select(), so nothing in src/ reads a returned row.
--
-- ── Updates ──────────────────────────────────────────────────
--
-- 049 rewrites a thread notification's type and title after the fact. The
-- trigger also runs on an update of type, title or link, so the category
-- follows the row. An update is never filtered: the row already exists and
-- deleting it from under an UPDATE would surprise whoever wrote the update.
--
-- RLS: a person reads and writes only their own preference rows, and only
-- staff may write them. An admin may read everyone's, to answer "why did she
-- not get that". Running this twice changes nothing.
-- ============================================================

-- ── The column ───────────────────────────────────────────────
alter table public.notifications
  add column if not exists category text;

comment on column public.notifications.category is
  'What kind of notice this is (098), set by the notifications_category_and_mute trigger from type, title and link. Never written by callers.';

-- ── The classifier ───────────────────────────────────────────
create or replace function public.notification_category(
  p_type  public.notification_type,
  p_title text,
  p_link  text
) returns text language sql immutable set search_path = public as $$
  select case
    when p_type::text = 'inventory_low'
      or coalesce(p_title, '') ilike 'low stock%'
      then 'low_stock'
    when p_type::text = 'inventory_approval'
      or coalesce(p_title, '') ilike 'stock updated%'
      or coalesce(p_title, '') ilike 'stock count saved%'
      or coalesce(p_title, '') ilike 'delivery saved%'
      then 'stock_changes'
    when p_type::text = 'message'
      then 'messages'
    when p_type::text in ('intake_flagged', 'consent_needed')
      then 'forms'
    when p_type::text in ('appointment_booked', 'appointment_reminder', 'appointment_changed',
                          'appointment_cancelled', 'waitlist_offer')
      then 'bookings'
    when p_type::text = 'order'
      or coalesce(p_title, '') ilike 'card payment to record%'
      or coalesce(p_title, '') ilike 'membership card declined%'
      or coalesce(p_title, '') ilike 'your membership payment%'
      or coalesce(p_title, '') ilike 'your payment link%'
      or coalesce(p_link, '') like '/dashboard/orders%'
      or coalesce(p_link, '') like '/dashboard/sell%'
      then 'payments'
    when coalesce(p_title, '') ilike 'you have not clocked in%'
      or coalesce(p_title, '') ilike 'you are still clocked in%'
      or coalesce(p_title, '') ilike 'licence expire%'
      or coalesce(p_link, '') like '/dashboard/timesheets%'
      or coalesce(p_link, '') like '/dashboard/settings/team%'
      then 'team'
    when coalesce(p_link, '') like '/dashboard/calendar%'
      or coalesce(p_link, '') like '/dashboard/appointments%'
      then 'bookings'
    else 'other'
  end;
$$;

comment on function public.notification_category(public.notification_type, text, text) is
  'The kind of notice a notification row is (098): low_stock, stock_changes, messages, forms, bookings, payments, team or other. Type first, then title and link.';

-- ── The default ──────────────────────────────────────────────
create or replace function public.notification_default_enabled(p_category text)
returns boolean language sql immutable set search_path = public as $$
  select coalesce(p_category, 'other') <> 'low_stock';
$$;

comment on function public.notification_default_enabled(text) is
  'Whether a staff member gets a category when they have not chosen (098). Off for low_stock, on for everything else.';

-- ── The preferences ──────────────────────────────────────────
create table if not exists public.staff_notification_prefs (
  user_id    uuid not null references public.profiles(id) on delete cascade,
  category   text not null,
  enabled    boolean not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, category)
);

do $do$ begin
  alter table public.staff_notification_prefs
    add constraint staff_notification_prefs_category_check
    check (category in ('low_stock', 'stock_changes', 'messages', 'forms',
                        'bookings', 'payments', 'team', 'other'));
exception when duplicate_object then null; end $do$;

comment on table public.staff_notification_prefs is
  'Which kinds of notification a staff member has turned on or off (098). No row = notification_default_enabled().';

drop trigger if exists staff_notification_prefs_touch on public.staff_notification_prefs;
create trigger staff_notification_prefs_touch before update on public.staff_notification_prefs
  for each row execute function public.touch_updated_at();

alter table public.staff_notification_prefs enable row level security;

revoke all on public.staff_notification_prefs from anon;
grant select, insert, update, delete on public.staff_notification_prefs to authenticated;

drop policy if exists "read own notification prefs" on public.staff_notification_prefs;
create policy "read own notification prefs" on public.staff_notification_prefs
  for select using (user_id = auth.uid() or public.is_admin());

drop policy if exists "add own notification prefs" on public.staff_notification_prefs;
create policy "add own notification prefs" on public.staff_notification_prefs
  for insert with check (user_id = auth.uid() and public.is_staff());

drop policy if exists "change own notification prefs" on public.staff_notification_prefs;
create policy "change own notification prefs" on public.staff_notification_prefs
  for update using (user_id = auth.uid())
  with check (user_id = auth.uid() and public.is_staff());

drop policy if exists "remove own notification prefs" on public.staff_notification_prefs;
create policy "remove own notification prefs" on public.staff_notification_prefs
  for delete using (user_id = auth.uid());

-- ── The trigger ──────────────────────────────────────────────
-- SECURITY DEFINER so the lookup of the recipient's role and preference is the
-- same whoever is inserting: a staff member's PostgREST insert cannot read a
-- colleague's preference row under RLS, and must not have to.
create or replace function public.notifications_category_and_mute()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  recipient_role public.user_role;
  chosen boolean;
begin
  new.category := public.notification_category(new.type, new.title, new.link);

  if tg_op <> 'INSERT' then
    return new;
  end if;

  select p.role into recipient_role from public.profiles p where p.id = new.user_id;

  -- Clients, and a recipient the FK is about to reject, pass straight through.
  if recipient_role is null or recipient_role = 'client' then
    return new;
  end if;

  select s.enabled into chosen
  from public.staff_notification_prefs s
  where s.user_id = new.user_id and s.category = new.category;

  if coalesce(chosen, public.notification_default_enabled(new.category)) then
    return new;
  end if;

  return null;
end;
$$;

revoke all on function public.notifications_category_and_mute() from public;

drop trigger if exists notifications_category_and_mute on public.notifications;
create trigger notifications_category_and_mute
  before insert or update of type, title, link on public.notifications
  for each row execute function public.notifications_category_and_mute();

-- ── Backfill ─────────────────────────────────────────────────
-- Updating only `category` does not fire the trigger (it watches type, title
-- and link), so this neither recomputes twice nor filters anything.
update public.notifications
set category = public.notification_category(type, title, link)
where category is null;
