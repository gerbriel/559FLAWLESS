import Link from 'next/link'
import { redirect } from 'next/navigation'
import { Mail, UserCheck, Download } from 'lucide-react'
import { createClient } from '@/lib/supabase/server'
import { Input } from '@/components/ui/field'
import { Badge } from '@/components/ui/badge'
import {
  BroadcastComposer,
  type UnreachableSubscriber,
} from '@/components/shared/BroadcastComposer'
import { isManager, type UserRole } from '@/types/database'

export const dynamic = 'force-dynamic'

interface Props {
  searchParams: Promise<{ q?: string; filter?: string }>
}

const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'clients', label: 'Also clients' },
  { key: 'prospects', label: 'Not yet clients' },
  { key: 'unsubscribed', label: 'Unsubscribed' },
]

/**
 * The newsletter, in one place: write one, see what went out, and see who is on
 * the list. It used to be two pages, Send newsletter under Marketing and the
 * list under Clients; /dashboard/marketing/broadcast and
 * /dashboard/clients/newsletter now forward here.
 *
 * Someone can subscribe long before they ever book, so a subscription stands on
 * its own record. When an account appears under the same address the two are
 * linked automatically (migration 022).
 *
 * Manager and up, like the rest of Marketing and like send_broadcast itself.
 */
export default async function NewsletterPage({ searchParams }: Props) {
  const { q, filter } = await searchParams
  const active = filter ?? 'all'

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles')
    .select('role')
    .eq('id', user.id)
    .maybeSingle()

  if (!isManager((profile?.role ?? 'provider') as UserRole)) redirect('/dashboard')

  // For the composer: who the in-app send reaches, who needs an email by hand,
  // and the last ten sends. Independent of the list's filter and search below.
  const [{ data: activeSubs }, { data: history }] = await Promise.all([
    supabase
      .from('newsletter_subscribers')
      .select('email, first_name, client_id')
      .eq('status', 'active'),
    supabase
      .from('broadcasts')
      .select('id, subject, audience, recipient_count, unreachable_count, created_at')
      .order('created_at', { ascending: false })
      .limit(10),
  ])
  const reachable = (activeSubs ?? []).filter((s) => s.client_id).length
  const unreachable: UnreachableSubscriber[] = (activeSubs ?? [])
    .filter((s) => !s.client_id)
    .map((s) => ({ email: s.email, first_name: s.first_name }))

  let query = supabase
    .from('newsletter_subscribers')
    .select('id, email, first_name, status, source, client_id, subscribed_at, unsubscribed_at')
    .order('subscribed_at', { ascending: false })
    .limit(500)

  if (active === 'clients') query = query.not('client_id', 'is', null)
  if (active === 'prospects') query = query.is('client_id', null).eq('status', 'active')
  if (active === 'unsubscribed') query = query.neq('status', 'active')

  if (q?.trim()) {
    query = query.ilike('email', `%${q.trim()}%`)
  }

  const { data: subscribers } = await query
  const rows = subscribers ?? []

  // Name the ones who turned into clients, so the list reads as people.
  const linkedIds = rows.map((r) => r.client_id).filter((id): id is string => !!id)
  const { data: linked } = linkedIds.length
    ? await supabase.from('profiles').select('id, first_name, last_name').in('id', linkedIds)
    : { data: [] }

  const nameById = new Map(
    (linked ?? []).map((p) => [p.id, `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim()])
  )

  const clientCount = rows.filter((r) => r.client_id).length
  const activeCount = rows.filter((r) => r.status === 'active').length

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-baseline gap-4">
          <h1 className="display text-3xl">Newsletter</h1>
          <span className="text-sm text-[var(--color-muted)]">
            {activeCount} subscribed · {clientCount} also clients
          </span>
        </div>
        <a
          href="/api/newsletter/export"
          className="label-caps flex min-h-11 items-center gap-2 border border-[var(--color-border)] px-4 hover:border-[var(--color-foreground)]"
        >
          <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
          Export CSV
        </a>
      </div>

      <p className="mt-2 max-w-prose text-sm text-[var(--color-muted)]">
        Write once and it lands in the inbox of everyone on the list who has an account
        here. They can reply, and it comes back as an ordinary conversation.
      </p>

      <section className="mt-8">
        <h2 className="display text-xl">Send a newsletter</h2>
        <div className="mt-5">
          <BroadcastComposer reachableCount={reachable} unreachable={unreachable} />
        </div>
      </section>

      {(history?.length ?? 0) > 0 && (
        <section className="mt-14">
          <h2 className="display text-xl">Already sent</h2>
          <ul className="mt-5 divide-y divide-[var(--color-border)] border-y border-[var(--color-border)]">
            {(history ?? []).map((b) => (
              <li key={b.id} className="flex flex-wrap items-baseline justify-between gap-4 py-4">
                <div className="min-w-0">
                  <p className="text-sm">{b.subject}</p>
                  <p className="mt-0.5 text-xs text-[var(--color-muted)]">
                    {new Date(b.created_at).toLocaleString('en-US', {
                      month: 'short',
                      day: 'numeric',
                      year: 'numeric',
                      hour: 'numeric',
                      minute: '2-digit',
                    })}
                  </p>
                </div>
                <span className="text-xs tabular-nums text-[var(--color-muted)]">
                  {b.recipient_count} in app
                  {b.unreachable_count > 0 && ` · ${b.unreachable_count} needed email`}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section id="subscribers" className="mt-14 scroll-mt-24">
      <h2 className="display text-xl">Who is on the list</h2>
      <nav className="mt-5 flex flex-wrap gap-x-6 gap-y-2" aria-label="Filter">
        {FILTERS.map((f) => (
          <Link
            key={f.key}
            href={`/dashboard/marketing/newsletter?filter=${f.key}#subscribers`}
            className={`text-sm ${
              active === f.key
                ? 'text-[var(--color-foreground)] underline underline-offset-4'
                : 'text-[var(--color-muted)]'
            }`}
          >
            {f.label}
          </Link>
        ))}
      </nav>

      <form className="mt-6 max-w-md" action="/dashboard/marketing/newsletter#subscribers">
        <input type="hidden" name="filter" value={active} />
        <Input
          type="search"
          name="q"
          defaultValue={q ?? ''}
          placeholder="Search by email"
          aria-label="Search subscribers"
        />
      </form>

      {rows.length === 0 ? (
        <p className="mt-10 border border-[var(--color-border)] bg-[var(--color-surface)] p-8 text-sm text-[var(--color-muted)]">
          {q ? 'Nobody matched that search.' : 'No signups yet.'}
        </p>
      ) : (
        <ul className="mt-8 divide-y divide-[var(--color-border)] border-y border-[var(--color-border)]">
          {rows.map((s) => {
            const name = s.client_id ? nameById.get(s.client_id) : null

            return (
              <li
                key={s.id}
                className="flex flex-wrap items-center justify-between gap-4 py-4"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    {s.client_id ? (
                      <Link
                        href={`/dashboard/clients/${s.client_id}`}
                        className="text-sm underline underline-offset-4 hover:text-[var(--color-accent)]"
                      >
                        {name || s.email}
                      </Link>
                    ) : (
                      <span className="text-sm">{s.first_name || s.email}</span>
                    )}

                    {s.client_id ? (
                      <Badge tone="success">
                        <UserCheck className="h-3 w-3" strokeWidth={2} />
                        Client
                      </Badge>
                    ) : (
                      <Badge tone="neutral">
                        <Mail className="h-3 w-3" strokeWidth={2} />
                        Subscriber only
                      </Badge>
                    )}

                    {s.status !== 'active' && <Badge tone="warning">{s.status}</Badge>}
                  </div>

                  <p className="mt-1 text-xs text-[var(--color-muted)]">
                    {s.email}
                    {s.source ? ` · via ${s.source}` : ''}
                  </p>
                </div>

                <span className="text-xs tabular-nums text-[var(--color-muted)]">
                  {new Date(s.subscribed_at).toLocaleDateString('en-US', {
                    month: 'short',
                    day: 'numeric',
                    year: 'numeric',
                  })}
                </span>
              </li>
            )
          })}
        </ul>
      )}

      <p className="mt-8 max-w-prose text-xs text-[var(--color-muted)]">
        Someone who signs up here and later creates an account is matched on their email
        address automatically, and shows as a client above. Until then their signup is kept
        on its own.
      </p>
      </section>
    </div>
  )
}
