import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { isStaff, type NotificationCategory } from '@/types/database'
import { PageHeader, Panel } from '@/components/ui/dashboard'
import { NOTIFICATION_CATEGORIES } from '@/lib/notification-categories'
import { MyNotificationsForm } from './MyNotificationsForm'

export const dynamic = 'force-dynamic'

/**
 * Which kinds of notification this staff member gets (098).
 *
 * Every staff role, because every staff role has a bell. The choice is the
 * person's own: RLS lets them read and write only their own rows in
 * `staff_notification_prefs`, and the trigger on `notifications` is what
 * actually stops a muted kind from being written. Not to be confused with
 * /dashboard/settings/notifications, which is what the studio sends clients.
 *
 * The code can ship before 098 is run. Until then the table does not exist,
 * and the page says so instead of failing.
 */
export default async function MyNotificationsPage() {
  const supabase = await createClient()

  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/login?next=/dashboard/settings/my-notifications')

  const { data: me } = await supabase
    .from('profiles')
    .select('role')
    .eq('id', user.id)
    .maybeSingle()

  if (!me || !isStaff(me.role)) redirect('/account')

  const { data: prefs, error } = await supabase
    .from('staff_notification_prefs')
    .select('category, enabled')
    .eq('user_id', user.id)

  const needsMigration = !!error && isMissingTable(error)

  const chosen = new Map<NotificationCategory, boolean>(
    (prefs ?? []).map((p) => [p.category, p.enabled])
  )
  const initial = Object.fromEntries(
    NOTIFICATION_CATEGORIES.map((c) => [c.id, chosen.get(c.id) ?? c.defaultOn])
  ) as Record<NotificationCategory, boolean>

  return (
    <div className="max-w-3xl">
      <PageHeader
        title="My notifications"
        lede="Choose what lands in your bell, and in any email copy of it. This changes only what you get, not what anyone else on the team gets."
        actions={
          <Link
            href="/dashboard/settings"
            className="label-caps text-[var(--color-muted)] hover:text-[var(--color-accent)]"
          >
            Settings
          </Link>
        }
      />

      {needsMigration ? (
        <Panel className="mt-8 p-6">
          <p className="text-sm">These choices need database update 098.</p>
          <p className="mt-1 text-sm text-[var(--color-muted)]">
            Until it is run, you get every kind of notification, the same as before.
          </p>
        </Panel>
      ) : error ? (
        <Panel className="mt-8 p-6">
          <p className="text-sm">Could not load your choices. Try again in a moment.</p>
        </Panel>
      ) : (
        <Panel className="mt-8 p-6">
          <MyNotificationsForm userId={user.id} initial={initial} />
        </Panel>
      )}
    </div>
  )
}

/** The table is not there yet: Postgres says 42P01, PostgREST says PGRST205. */
function isMissingTable(error: { code?: string; message?: string }): boolean {
  return (
    error.code === '42P01' ||
    error.code === 'PGRST205' ||
    (error.message ?? '').includes('staff_notification_prefs')
  )
}
