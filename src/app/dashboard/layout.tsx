import Link from 'next/link'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { DashboardNav } from '@/components/layout/DashboardNav'
import { Logo } from '@/components/layout/Logo'
import { SignOutButton } from '@/components/layout/SignOutButton'
import { NotificationBell } from '@/components/layout/NotificationBell'
import { LocationSwitcher } from '@/components/layout/LocationSwitcher'
import { TimeClockPanel } from '@/components/shared/TimeClockPanel'
import { isStaff, ROLE_LABELS, type UserRole } from '@/types/database'

export const dynamic = 'force-dynamic'

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) redirect('/login?next=/dashboard')

  const { data: profile } = await supabase
    .from('profiles')
    .select('role, first_name, display_name, suspended_at')
    .eq('id', user.id)
    .maybeSingle()

  // Middleware bounces clients already; this is the second lock on the door.
  if (!profile || !isStaff(profile.role) || profile.suspended_at) {
    redirect('/account')
  }

  const role = profile.role as UserRole

  /**
   * How wide the menu was left, decided here so it is right on the first paint.
   *
   * `DashboardNav` is what writes this cookie — the name is spelled there too,
   * with the reasoning. It cannot be imported from a `'use client'` module,
   * because on the server those exports are client references rather than the
   * values themselves. This route is already `force-dynamic`, so reading a
   * cookie costs nothing it was not already paying.
   */
  const navCollapsed = (await cookies()).get('dash_nav')?.value === 'rail'

  const [
    { count: unreadNotifications },
    { count: unreadThreads },
    { count: pendingApprovals },
    { data: studioSettings },
  ] = await Promise.all([
    supabase
      .from('notifications')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .is('read_at', null),
    supabase
      .from('message_threads')
      .select('id', { count: 'exact', head: true })
      .eq('staff_unread', true)
      .neq('status', 'archived'),
    // What is waiting on a person. Unscoped on purpose: the SELECT policies in
    // 004 are what decide whose queue this is — a provider counts her own, front
    // desk and up count the studio — which is the same line the queue's own
    // page draws.
    supabase
      .from('appointments')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'pending')
      .not('requested_at', 'is', null),
    supabase.from('booking_settings').select('time_clock_enabled, my_hours_enabled').eq('id', 1).maybeSingle(),
  ])

  // The studio's switch (077). Absent row or column reads as on — the default.
  const timeClock = studioSettings?.time_clock_enabled ?? true
  const myHours = studioSettings?.my_hours_enabled ?? true

  return (
    // `dash` is the scope that softens this side of the app — rounded panels,
    // pill controls. The storefront stays square. See globals.css.
    <div className="dash flex min-h-screen flex-col">
      <header className="sticky top-0 z-30 border-b border-[var(--color-border)] bg-[var(--color-background)]">
        <div className="flex h-16 items-center justify-between gap-6 px-6">
          <div className="flex items-center gap-8">
            <Link
              href="/dashboard"
              className="flex items-center gap-2.5 text-[var(--color-accent)]"
            >
              <Logo className="h-10" />
              <span className="label-caps text-[0.5625rem]">Studio</span>
            </Link>
            <span className="label-caps hidden text-[var(--color-muted)] sm:block">
              {ROLE_LABELS[role]}
            </span>
          </div>

          <div className="flex items-center gap-5">
            {/* Renders nothing at all while there is one studio. */}
            <LocationSwitcher />
            {/* One tap to clock in or out. Self-contained; renders nothing for
                anyone with no shift to punch — or for anyone at all when the
                studio has switched the clock off in Settings. */}
            {timeClock && <TimeClockPanel compact />}
            <NotificationBell
              count={unreadNotifications ?? 0}
              pendingCount={pendingApprovals ?? 0}
              canApprove
              settingsHref="/dashboard/settings/my-notifications"
            />
            <Link
              href="/"
              className="label-caps hidden text-[var(--color-muted)] hover:text-[var(--color-accent)] sm:block"
            >
              View site
            </Link>
            <SignOutButton />
          </div>
        </div>
      </header>

      <div className="flex flex-1 flex-col lg:flex-row">
        {/* The name the menu greets you with. `display_name` is what a provider
            chose to be called; the first name is the fallback, and the last
            one is for an account that has neither yet. */}
        <DashboardNav
          role={role}
          unreadThreads={unreadThreads ?? 0}
          userName={profile.display_name || profile.first_name || 'Team member'}
          initialCollapsed={navCollapsed}
          timeClock={timeClock}
          myHours={myHours}
        />
        <main className="min-w-0 flex-1 px-6 py-10 lg:px-10">{children}</main>
      </div>
    </div>
  )
}
