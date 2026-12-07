import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { ButtonLink } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import {
  Avatar,
  EmptyState,
  PageHeader,
  Pagination,
  Panel,
  SearchField,
} from '@/components/ui/dashboard'
import { NewClientForm } from '@/components/shared/NewClientForm'
import {
  BulkActionBar,
  SelectAll,
  SelectRow,
  SelectionProvider,
} from '@/components/shared/ClientSelection'
import { SectionTabs } from '@/components/layout/SectionTabs'
import { formatMoney } from '@/lib/utils'
import { isFrontDesk, type UserRole } from '@/types/database'
import {
  AlertTriangle,
  ArrowUpRight,
  CalendarPlus,
  CheckCircle2,
  SearchX,
  ShoppingCart,
  Users,
} from 'lucide-react'

export const dynamic = 'force-dynamic'

/**
 * How many people a page of the roster holds. Small enough that the whole
 * page is one screen's worth of scrolling, and it also bounds the four
 * follow-up queries below — they look up form status only for the rows
 * actually on screen.
 */
const PAGE_SIZE = 25

/**
 * One grid template, shared by the header row and every row under it, so the
 * columns line up without either one knowing about the other. Below `sm` the
 * grid collapses to a single column and each row stacks — a phone scrolls
 * down, never sideways.
 */
const COLUMNS =
  'sm:grid-cols-[1.25rem_minmax(0,1.7fr)_minmax(0,1.7fr)_minmax(0,1fr)_auto_2.75rem]'

/** The small circle at the end of a row. Full 44px until there is a mouse. */
const ROW_ACTION =
  'flex h-11 w-11 items-center justify-center rounded-full border border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-muted)] transition-colors hover:border-[var(--color-accent)] hover:text-[var(--color-foreground)] sm:h-9 sm:w-9'

/**
 * The filter's two pills, which are links.
 *
 * Same shape as the kit's `FilterPills`, deliberately not that component: it is
 * a radiogroup with an onChange and would drag a client boundary across a page
 * whose filter already lives in the URL beside the search and the page number.
 * Anchors keep it there — shareable, refreshable, and back-buttonable. Full
 * 44px until there is a mouse, like everything else that gets tapped.
 */
const PILL =
  'flex min-h-11 items-center rounded-full border px-4 text-sm transition-colors sm:min-h-9'
const PILL_ON =
  'border-[var(--color-foreground)] bg-[var(--color-foreground)] text-[var(--color-background)]'
const PILL_OFF =
  'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-foreground)] hover:border-[var(--color-accent)]'

interface Props {
  searchParams: Promise<{ q?: string; page?: string; show?: string }>
}

export default async function ClientsPage({ searchParams }: Props) {
  const { q, page: pageParam, show } = await searchParams
  const supabase = await createClient()

  const term = q?.trim() ?? ''
  const page = Math.max(1, Number.parseInt(pageParam ?? '1', 10) || 1)
  const offset = (page - 1) * PAGE_SIZE
  const unclaimedOnly = show === 'unclaimed'

  // Paging lives in the URL so a refresh lands where you were and a link can be
  // handed to someone else. The search and the filter come along for the ride;
  // page 1 is the bare URL rather than `?page=1`.
  function hrefFor(n: number): string {
    const params = new URLSearchParams()
    if (term) params.set('q', term)
    if (unclaimedOnly) params.set('show', 'unclaimed')
    if (n > 1) params.set('page', String(n))
    const query = params.toString()
    return query ? `/dashboard/clients?${query}` : '/dashboard/clients'
  }

  /**
   * The filter's own two URLs. Changing filter drops the page number on
   * purpose — the same reasoning as the search box, which is deliberately not
   * a field of the pager: a different question starts at the top of its own
   * answer rather than on whatever page you were on.
   */
  function viewHref(which: 'all' | 'unclaimed'): string {
    const params = new URLSearchParams()
    if (term) params.set('q', term)
    if (which === 'unclaimed') params.set('show', 'unclaimed')
    const query = params.toString()
    return query ? `/dashboard/clients?${query}` : '/dashboard/clients'
  }

  /**
   * Who has never signed in — the thing `auth.users` knows and nothing here
   * could ask until 055. It comes back as booleans keyed by profile id: no
   * address, no timestamp, nothing out of that table.
   *
   * In this mode it has to run FIRST. The roster query pages and counts under
   * the filter, so the ids have to be in hand before it is built. 055 refuses
   * anyone below front desk, and a provider has no button that sets this — so
   * one who arrives with the URL by hand is put back on the plain roster
   * rather than shown an error page.
   */
  const rosterClaims = unclaimedOnly
    ? await supabase.rpc('client_claim_status', { p_ids: null })
    : null
  if (rosterClaims?.error) redirect(viewHref('all'))

  let query = supabase
    .from('profiles')
    // The FK must be named. `client_records` points at `profiles` twice —
    // `client_id` and `preferred_provider_id` — so a bare `client_records(...)`
    // embed is ambiguous. PostgREST answers that with an error rather than
    // rows, which silently rendered this page as "no clients" even when
    // clients existed.
    .select(
      'id, first_name, last_name, email, phone, created_at, client_records!client_records_client_id_fkey(visit_count, last_visit_at, no_show_count, lifetime_value_cents)',
      // The count is what tells the pager how many pages there are, and it is
      // counted under the same filters and the same RLS as the rows.
      { count: 'exact' }
    )
    .eq('role', 'client')
    .order('created_at', { ascending: false })
    .range(offset, offset + PAGE_SIZE - 1)

  if (term) {
    const pattern = `%${term}%`
    query = query.or(
      `first_name.ilike.${pattern},last_name.ilike.${pattern},email.ilike.${pattern},phone.ilike.${pattern}`
    )
  }

  if (unclaimedOnly) {
    // Narrowed by id rather than by a column, because the answer is not in
    // this table. An empty list is a real answer — everybody has signed in —
    // and PostgREST renders it as no rows rather than as no filter.
    query = query.in(
      'id',
      (rosterClaims?.data ?? []).filter((r) => !r.has_signed_in).map((r) => r.profile_id)
    )
  }

  // The roster itself needs nothing from the session, so the session read rides
  // alongside it rather than costing a round trip of its own.
  const [
    {
      data: { user },
    },
    { data: clients, count },
  ] = await Promise.all([supabase.auth.getUser(), query])

  if (!user) redirect('/login?next=/dashboard/clients')

  const total = count ?? 0
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE))

  // A hand-typed `?page=99` on a list of forty would otherwise render as "no
  // clients", which reads as an empty CRM rather than as a page past the end.
  if (page > pageCount && total > 0) redirect(hrefFor(pageCount))

  // Fetch form statuses and analytics for all clients
  const clientIds = clients?.map(c => c.id) ?? []

  const [
    { data: viewer },
    { data: consents },
    { data: intakes },
    { data: analytics },
    { data: stubMatches },
    { data: tags },
  ] = await Promise.all([
    // A provider reaches this page — the sidebar offers Clients to her, and RLS
    // gives her the people she treats. What she cannot do is anything that goes
    // through front-desk-only doors, so the role decides which of those to
    // offer. Least privilege on a missing profile, as everywhere else.
    supabase.from('profiles').select('role').eq('id', user.id).maybeSingle(),
    supabase
      .from('consent_signatures')
      .select('client_id, expires_at')
      .in('client_id', clientIds),
    supabase
      .from('intake_submissions')
      .select('client_id, flags, reviewed_at')
      .in('client_id', clientIds),
    supabase
      .from('analytics_events')
      .select('user_id, event')
      .in('user_id', clientIds),
    // Somebody the studio imported without an email address is a client it
    // knows, and searching for them here must not answer "no such person".
    // They are not folded into the roster — they have no account, and half of
    // its columns would be blank for them — but a search says where they are.
    // Only when there is a search: the roster's own job is unchanged.
    term
      ? supabase
          .from('client_stubs')
          .select('id, first_name, last_name, email, phone')
          .is('claimed_by', null)
          .or(
            `first_name.ilike.%${term}%,last_name.ilike.%${term}%,email.ilike.%${term}%,phone.ilike.%${term}%`
          )
          .order('created_at', { ascending: false })
          .limit(5)
      : Promise.resolve({ data: [] }),
    // The tags a selection can be given. Read by everyone — 005 lets staff see
    // them — and only offered to the roles that can apply one.
    supabase.from('client_tags').select('id, name').order('name'),
  ])

  const role = (viewer?.role ?? 'provider') as UserRole
  const booksForOthers = isFrontDesk(role)

  // Filtered, the roster-wide read above already covers every row on screen.
  // Unfiltered, ask about the twenty-five that are — and only for the people
  // 055 will answer, which is the same set who have anything to do about it.
  const pageClaims =
    booksForOthers && !unclaimedOnly && clientIds.length > 0
      ? (await supabase.rpc('client_claim_status', { p_ids: clientIds })).data
      : null

  const claimByClient = new Map<string, { signedIn: boolean; invited: boolean }>()
  for (const row of rosterClaims?.data ?? pageClaims ?? []) {
    claimByClient.set(row.profile_id, {
      signedIn: row.has_signed_in,
      invited: row.invitation_pending,
    })
  }

  // The ids on this page the bulk bar can actually invite. The server re-reads
  // all of it before issuing anything; this is what lets the button appear for
  // a selection that has somebody in it and stay away from one that does not.
  const unclaimedOnPage = clientIds.filter((id) => claimByClient.get(id)?.signedIn === false)

  // Build status maps
  const now = new Date()
  const expiredConsentsMap = new Map<string, number>()
  consents?.forEach(c => {
    if (c.expires_at && new Date(c.expires_at) < now) {
      expiredConsentsMap.set(c.client_id, (expiredConsentsMap.get(c.client_id) ?? 0) + 1)
    }
  })

  const flaggedIntakesMap = new Map<string, number>()
  // Presence, not just problems. A submitted intake with no flags is the
  // normal case and previously rendered nothing at all, which is
  // indistinguishable from "never filled anything in".
  const hasIntakeSet = new Set<string>()
  const intakeNeedsReviewSet = new Set<string>()
  intakes?.forEach(i => {
    hasIntakeSet.add(i.client_id)
    if (i.flags && i.flags.length > 0) {
      if (!i.reviewed_at) {
        flaggedIntakesMap.set(i.client_id, (flaggedIntakesMap.get(i.client_id) ?? 0) + 1)
      }
    } else if (!i.reviewed_at) {
      intakeNeedsReviewSet.add(i.client_id)
    }
  })

  const hasConsentSet = new Set<string>()
  consents?.forEach(c => hasConsentSet.add(c.client_id))

  const bookingAbandonedMap = new Map<string, number>()
  analytics?.forEach(e => {
    if (e.event === 'booking_started' || e.event === 'booking_abandoned') {
      const current = bookingAbandonedMap.get(e.user_id!) ?? 0
      bookingAbandonedMap.set(e.user_id!, current + (e.event === 'booking_started' ? 1 : -1))
    }
  })

  const shown = clients?.length ?? 0
  const lede =
    total === 0
      ? undefined
      : unclaimedOnly
        ? term
          ? `${total} ${total === 1 ? 'match' : 'matches'} for “${term}” who have never signed in.`
          : `${total} ${total === 1 ? 'client has' : 'clients have'} never signed in${
              pageCount > 1 ? ` — showing ${offset + 1}–${offset + shown}` : ''
            }.`
        : term
          ? `${total} ${total === 1 ? 'match' : 'matches'} for “${term}”.`
          : pageCount > 1
            ? `${total} clients, newest first — showing ${offset + 1}–${offset + shown}.`
            : `${total} ${total === 1 ? 'client' : 'clients'}, newest first.`

  return (
    <div>
      <PageHeader
        title="Clients"
        lede={lede}
        actions={
          // Both doors are front-desk-only: /api/admin/clients/create answers
          // 403 below front desk, and book-for-client redirects. Offering
          // either to a provider is a control that can only fail on use.
          booksForOthers && (
            <>
              <ButtonLink
                href="/dashboard/appointments/book-for-client"
                variant="subtle"
                size="sm"
              >
                <CalendarPlus className="h-4 w-4" strokeWidth={1.75} />
                Book appointment
              </ButtonLink>
              <NewClientForm />
            </>
          )
        }
      />

      {/* View switcher — the roster, the people the studio knows who have not
          signed up, and newsletter signups: one audience seen three ways, so
          they live side by side rather than in separate sections of the
          dashboard.

          Both of the others are front-desk work: each of those routes redirects
          a provider to /dashboard. With the tabs hidden, one tab is left and
          SectionTabs renders nothing — for a provider, Clients is just the
          list. */}
      <SectionTabs
        label="View"
        root="/dashboard/clients"
        tabs={[
          { href: '/dashboard/clients', label: 'Clients' },
          {
            href: '/dashboard/clients/members',
            label: 'Members',
            visible: booksForOthers,
          },
          {
            href: '/dashboard/clients/stubs',
            label: 'Not signed up',
            visible: booksForOthers,
          },
        ]}
      />

      <div className="mt-6 flex flex-wrap items-end justify-between gap-4">
        {/* A GET form, so the search is in the URL like everything else here.
            `page` is deliberately not a field: a new search starts at the top
            of its own results rather than on whatever page you happened to be
            on. `show` is one, so searching does not silently drop the filter. */}
        <form role="search" className="w-full max-w-xl">
          {unclaimedOnly && <input type="hidden" name="show" value="unclaimed" />}
          <SearchField name="q" defaultValue={q ?? ''} label="Search by name, email, or phone" />
        </form>

        {/* "Who do I still need to get onto the system", in one press. Front
            desk only: 055 answers nobody below it, and the invitation behind
            the filter is front-desk work in every other part of this app. */}
        {booksForOthers && (
          <nav aria-label="Filter the roster" className="flex flex-wrap gap-2">
            <Link
              href={viewHref('all')}
              aria-current={unclaimedOnly ? undefined : 'page'}
              className={`${PILL} ${unclaimedOnly ? PILL_OFF : PILL_ON}`}
            >
              Everyone
            </Link>
            <Link
              href={viewHref('unclaimed')}
              aria-current={unclaimedOnly ? 'page' : undefined}
              className={`${PILL} ${unclaimedOnly ? PILL_ON : PILL_OFF}`}
            >
              Never signed in
            </Link>
          </nav>
        )}
      </div>

      {/* Above the results rather than below them, because the case this is for
          is a search that otherwise looks like a dead end: the person is on the
          studio's list, they simply have no account yet. Front desk only — a
          provider cannot invite anybody, so the door would not open. */}
      {booksForOthers && (stubMatches?.length ?? 0) > 0 && (
        <Panel className="mt-6 p-5">
          <p className="label-caps text-[var(--color-muted)]">
            Also on the studio&rsquo;s list, not signed up yet
          </p>
          <ul className="mt-3 divide-y divide-[var(--color-border)]">
            {(stubMatches ?? []).map((stub) => {
              const stubName = `${stub.first_name} ${stub.last_name ?? ''}`.trim()
              return (
                <li key={stub.id} className="flex flex-wrap items-center gap-3 py-2.5">
                  <Avatar name={stubName} size="sm" />
                  <Link
                    href={`/dashboard/clients/stubs/${stub.id}`}
                    className="text-sm transition-colors hover:text-[var(--color-accent)]"
                  >
                    {stubName}
                  </Link>
                  <span className="text-sm text-[var(--color-muted)]">
                    {stub.email ?? stub.phone ?? 'No contact details'}
                  </span>
                  <Badge tone="neutral" size="sm" className="ml-auto">
                    No account
                  </Badge>
                </li>
              )
            })}
          </ul>
          <p className="mt-3 text-xs text-[var(--color-muted)]">
            Open one to send them an invitation, or see everyone waiting under{' '}
            <Link
              href="/dashboard/clients/stubs"
              className="underline underline-offset-4 hover:text-[var(--color-foreground)]"
            >
              Not signed up
            </Link>
            .
          </p>
        </Panel>
      )}

      {total === 0 ? (
        unclaimedOnly ? (
          <EmptyState
            className="mt-8"
            icon={CheckCircle2}
            title={term ? 'Nobody matching that is waiting' : 'Everyone has signed in'}
            description={
              term
                ? `Nobody matching “${term}” is sitting on an account they have never used.`
                : 'Every client on the roster has been into their account at least once. People the studio knows who have no account at all are under Not signed up.'
            }
            action={
              <ButtonLink href={viewHref('all')} variant="subtle" size="sm">
                Show all clients
              </ButtonLink>
            }
          />
        ) : term ? (
          <EmptyState
            className="mt-8"
            icon={SearchX}
            title="Nothing matched that search"
            description={`No name, email address or phone number on the list contains “${term}”.`}
            action={
              <ButtonLink href="/dashboard/clients" variant="subtle" size="sm">
                Show all clients
              </ButtonLink>
            }
          />
        ) : (
          <EmptyState
            className="mt-8"
            icon={Users}
            title="No clients yet"
            description={
              booksForOthers
                ? 'Anyone who books online lands here on their own. Add a walk-in or a phone booking yourself.'
                : 'The clients you treat appear here once they have an appointment with you.'
            }
            action={booksForOthers ? <NewClientForm /> : undefined}
          />
        )
      ) : (
        <SelectionProvider pageIds={(clients ?? []).map((c) => c.id)}>
          <Panel className="mt-8 overflow-visible">
            {/* Column headings, for the widths that have columns. On a phone
                the rows stack and each value reads for itself, so the header
                would be a heading for nothing. */}
            {/* Not aria-hidden any more: it holds the select-everyone tick, and
                a focusable control inside a hidden subtree is reachable by Tab
                and invisible to a screen reader at the same time. It is
                `hidden sm:grid`, so on a phone it is display:none and announced
                to nobody regardless. */}
            <div
              className={`label-caps hidden items-center gap-x-6 border-b border-[var(--color-border)] px-5 py-3.5 text-[var(--color-muted)] sm:grid ${COLUMNS}`}
            >
              {booksForOthers ? <SelectAll /> : <span />}
              <span>Name</span>
              <span>Email</span>
              <span>Phone</span>
              <span className="text-right">Visits &amp; value</span>
              <span />
            </div>

            <ul className="divide-y divide-[var(--color-border)]">
              {(clients ?? []).map((c) => {
                const record = c.client_records as unknown as {
                  visit_count: number
                  last_visit_at: string | null
                  no_show_count: number
                  lifetime_value_cents: number
                } | null

                const expiredConsents = expiredConsentsMap.get(c.id) ?? 0
                const flaggedIntakes = flaggedIntakesMap.get(c.id) ?? 0
                const abandonedBookings = bookingAbandonedMap.get(c.id) ?? 0
                const hasIntake = hasIntakeSet.has(c.id)
                const intakeUnreviewed = intakeNeedsReviewSet.has(c.id)
                const hasConsent = hasConsentSet.has(c.id)
                const claim = claimByClient.get(c.id)

                // A record created by staff mid-call can be missing a name;
                // the email is what the person is known by until it arrives,
                // and a row with nothing to click on would strand the record.
                const name = `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim()
                const label = name || c.email || 'Unnamed client'

                return (
                  <li
                    key={c.id}
                    className={`relative grid cursor-pointer items-center gap-x-6 gap-y-2 px-5 py-4 transition-colors hover:bg-[var(--color-linen)] dark:hover:bg-[var(--color-background)] ${COLUMNS}`}
                  >
                    {/* The name is the link to the record. It used to be the
                        whole row, which cannot hold the quick action beside it
                        — a link inside a link is not markup a browser has an
                        opinion about worth relying on. The padding keeps a long
                        name off the action button on a phone, where that button
                        is pinned to the corner rather than stacked last. */}
                    {/* Sits in its own grid column from sm up; on a phone the
                        row stacks, so it rides along beside the name instead of
                        claiming a line of its own. */}
                    {booksForOthers ? (
                      <div className="absolute left-5 top-4 z-10 sm:relative sm:left-auto sm:top-auto">
                        <SelectRow id={c.id} label={label} />
                      </div>
                    ) : (
                      <span className="hidden sm:block" />
                    )}

                    <div
                      className={`flex min-w-0 items-center gap-3.5 pr-12 sm:pr-0 ${
                        booksForOthers ? 'pl-8 sm:pl-0' : ''
                      }`}
                    >
                      <Avatar name={label} />
                      <div className="min-w-0">
                        {/* The name is still the one link to the record, but its
                            click area is stretched over the whole row (the
                            ::after covers the <li>, which is `relative`). The
                            checkbox, email, phone and action buttons sit above
                            it with z-10, so each still does its own job, and
                            there is no link nested inside a link. */}
                        <Link
                          href={`/dashboard/clients/${c.id}`}
                          className="block truncate transition-colors after:absolute after:inset-0 after:content-[''] hover:text-[var(--color-accent)]"
                        >
                          {label}
                        </Link>

                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {/* Never signed in. Neutral, not a warning: an
                              account made for a walk-in in the room is a
                              perfectly ordinary thing for the studio to be
                              holding, and most of a healthy roster will never
                              show this. It says which of the two states it is,
                              because "we have not asked them" and "we asked
                              and they have not come" want different follow-ups
                              from the person reading the row. */}
                          {claim?.signedIn === false && (
                            <Badge tone="neutral" size="sm">
                              {claim.invited ? 'Invited, not signed in' : 'Never signed in'}
                            </Badge>
                          )}
                          {/* Forms status, always shown — a client with nothing
                              on file is the one you most need to spot. */}
                          {!hasIntake ? (
                            <Badge tone="neutral" size="sm">No intake on file</Badge>
                          ) : intakeUnreviewed ? (
                            <Badge tone="info" size="sm">Intake awaiting review</Badge>
                          ) : (
                            <Badge tone="success" size="sm">
                              <CheckCircle2 className="h-3 w-3" strokeWidth={2} />
                              Intake complete
                            </Badge>
                          )}
                          {!hasConsent && (
                            <Badge tone="neutral" size="sm">No consent signed</Badge>
                          )}
                          {expiredConsents > 0 && (
                            <Badge tone="warning" size="sm">
                              <AlertTriangle className="h-3 w-3" strokeWidth={2} />
                              {expiredConsents} consent expired
                            </Badge>
                          )}
                          {flaggedIntakes > 0 && (
                            <Badge tone="danger" size="sm">
                              <AlertTriangle className="h-3 w-3" strokeWidth={2} />
                              {flaggedIntakes} intake flag{flaggedIntakes > 1 ? 's' : ''}
                            </Badge>
                          )}
                          {abandonedBookings > 0 && (
                            <Badge tone="info" size="sm">
                              <ShoppingCart className="h-3 w-3" strokeWidth={2} />
                              {abandonedBookings} abandoned
                            </Badge>
                          )}
                          {/* Missed appointments sit with the other statuses
                              rather than beside the visit count, so everything
                              worth noticing about someone is in one place. */}
                          {(record?.no_show_count ?? 0) > 0 && (
                            <Badge tone="danger" size="sm">
                              {record!.no_show_count} no-show
                            </Badge>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="min-w-0 text-sm text-[var(--color-muted)]">
                      {c.email ? (
                        <a
                          href={`mailto:${c.email}`}
                          className="relative z-10 inline-block max-w-full truncate align-bottom transition-colors hover:text-[var(--color-foreground)]"
                        >
                          {c.email}
                        </a>
                      ) : (
                        // The dash holds an empty column open. Stacked on a
                        // phone there is no column to hold, and a lone dash
                        // under someone's name is a puzzle.
                        <span className="hidden sm:block" aria-hidden>
                          —
                        </span>
                      )}
                    </div>

                    <div className="text-sm text-[var(--color-muted)]">
                      {c.phone ? (
                        <a
                          href={`tel:${c.phone}`}
                          className="relative z-10 transition-colors hover:text-[var(--color-foreground)]"
                        >
                          {c.phone}
                        </a>
                      ) : (
                        <span className="hidden sm:block" aria-hidden>
                          —
                        </span>
                      )}
                    </div>

                    <div className="text-sm tabular-nums text-[var(--color-muted)] sm:text-right">
                      {record?.visit_count ?? 0} {record?.visit_count === 1 ? 'visit' : 'visits'}
                      <span className="mx-1.5" aria-hidden>·</span>
                      <span className="text-[var(--color-foreground)]">
                        {formatMoney(record?.lifetime_value_cents ?? 0)}
                      </span>
                    </div>

                    {/* The row's quick action. Booking for someone else is
                        front-desk-only — a provider gets the way into the
                        record instead, which is the thing this list is for
                        when you cannot book. */}
                    <div className="absolute right-4 top-4 z-10 sm:relative sm:right-auto sm:top-auto sm:justify-self-end">
                      {booksForOthers ? (
                        <Link
                          href={`/dashboard/appointments/book-for-client?client=${c.id}`}
                          className={ROW_ACTION}
                        >
                          <CalendarPlus className="h-4 w-4" strokeWidth={1.75} aria-hidden />
                          <span className="sr-only">Book an appointment for {label}</span>
                        </Link>
                      ) : (
                        <Link
                          href={`/dashboard/clients/${c.id}`}
                          className={ROW_ACTION}
                        >
                          <ArrowUpRight className="h-4 w-4" strokeWidth={1.75} aria-hidden />
                          <span className="sr-only">Open {label}&rsquo;s record</span>
                        </Link>
                      )}
                    </div>
                  </li>
                )
              })}
            </ul>
          </Panel>

          {/* Only for the people who can act on a selection. A provider sees
              the roster and no ticks — the actions behind them are front desk
              and above, and two of them are admin. */}
          {booksForOthers && (
            <BulkActionBar
              target="client"
              tags={tags ?? []}
              canAdmin={role === 'admin'}
              // Which of the ticked rows Invite would actually reach. The bar
              // shows the button only when the selection holds one of them,
              // and the confirmation says how many of a mixed selection it
              // will leave alone.
              unclaimedIds={unclaimedOnPage}
            />
          )}

          <Pagination page={page} pageCount={pageCount} hrefFor={hrefFor} className="mt-8" />
        </SelectionProvider>
      )}
    </div>
  )
}
