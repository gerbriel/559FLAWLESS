import { redirect } from 'next/navigation'
import { HandCoins } from 'lucide-react'
import { createClient } from '@/lib/supabase/server'
import { studioTimeZone } from '@/lib/csv/export'
import { ButtonLink } from '@/components/ui/button'
import { EmptyState, PageHeader, Panel, StatTile } from '@/components/ui/dashboard'
import { dateKeyInTimeZone, formatDateTimeInTimeZone, requestNow } from '@/lib/time'
import { formatMoney } from '@/lib/utils'
import { isFrontDesk, isManager, type UserRole } from '@/types/database'
import { TipRowActions } from './TipRowActions'

export const dynamic = 'force-dynamic'

const METHOD_LABELS: Record<string, string> = {
  cash: 'Cash',
  card: 'Card',
  apple_pay: 'Apple Pay',
  zelle: 'Zelle',
  paypal: 'PayPal',
  venmo: 'Venmo',
  cashapp: 'Cash App',
  other: 'Other',
}

type Person = { first_name: string | null; last_name: string | null } | null
const fullName = (p: Person, fallback: string) =>
  p ? `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim() || fallback : fallback

/**
 * The tips book (100): the most recent tips, and for a manager the two
 * corrections a mistake needs, who it was for and removing it. Totals over a
 * chosen period live in the Tips report; this is the working list.
 */
export default async function TipsPage() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: me } = await supabase.from('profiles').select('role').eq('id', user.id).maybeSingle()
  const role = (me?.role ?? 'client') as UserRole
  if (!isFrontDesk(role)) redirect('/dashboard')
  const canEdit = isManager(role)

  const [{ data: tips }, { data: staffRows }, timeZone] = await Promise.all([
    supabase
      .from('tips')
      .select(
        'id, amount_cents, method, received_at, guest_name, provider_id, stripe_payment_intent_id, provider:profiles!tips_provider_id_fkey(first_name, last_name), client:profiles!tips_client_id_fkey(first_name, last_name), orders(order_number)'
      )
      .order('received_at', { ascending: false })
      .limit(200),
    supabase
      .from('profiles')
      .select('id, first_name, last_name, email')
      .neq('role', 'client')
      .is('suspended_at', null)
      .order('first_name'),
    studioTimeZone(supabase),
  ])

  const rows = tips ?? []
  const staff = (staffRows ?? []).map((m) => ({
    id: m.id,
    name: `${m.first_name ?? ''} ${m.last_name ?? ''}`.trim() || (m.email ?? 'Staff'),
  }))

  // This month, in the studio's zone, from the rows on screen.
  const monthKey = dateKeyInTimeZone(new Date(requestNow()), timeZone).slice(0, 7)
  const thisMonth = rows.filter((t) => dateKeyInTimeZone(new Date(t.received_at), timeZone).startsWith(monthKey))
  const monthCents = thisMonth.reduce((sum, t) => sum + t.amount_cents, 0)
  const monthCash = thisMonth.filter((t) => t.method === 'cash').reduce((sum, t) => sum + t.amount_cents, 0)

  return (
    <div>
      <PageHeader
        title="Tips"
        lede="Every tip taken at the till, newest first. Tips are kept apart from sales and are never taxed."
        actions={
          <ButtonLink href="/dashboard/reports/tips" variant="subtle" size="sm">
            Totals by period
          </ButtonLink>
        }
      />

      <div className="mt-8 grid gap-3 sm:grid-cols-3">
        <StatTile label="This month" value={formatMoney(monthCents)} hint={`${thisMonth.length} ${thisMonth.length === 1 ? 'tip' : 'tips'}`} />
        <StatTile label="In cash" value={formatMoney(monthCash)} hint="This month" />
        <StatTile label="By card and other" value={formatMoney(monthCents - monthCash)} hint="This month" />
      </div>

      {rows.length === 0 ? (
        <EmptyState
          className="mt-8"
          icon={HandCoins}
          title="No tips yet"
          description="Type a tip into the Tip field on a sale and it lands here."
          action={
            <ButtonLink href="/dashboard/sell" size="sm">
              Open Sales
            </ButtonLink>
          }
        />
      ) : (
        <Panel className="mt-8 p-5">
          <ul className="divide-y divide-[var(--color-border)]">
            {rows.map((t) => {
              const order = (t.orders as { order_number: string | null } | null)?.order_number
              return (
                <li key={t.id} className="flex flex-wrap items-center gap-x-5 gap-y-2 py-3 text-sm">
                  <span className="display w-24 text-xl tabular-nums">{formatMoney(t.amount_cents)}</span>
                  <span className="min-w-0 flex-1">
                    For {fullName(t.provider as Person, 'nobody yet')}
                    <span className="block text-xs text-[var(--color-muted)]">
                      {formatDateTimeInTimeZone(new Date(t.received_at), timeZone)} ·{' '}
                      {fullName(t.client as Person, t.guest_name ?? 'Walk-in')} ·{' '}
                      {METHOD_LABELS[t.method] ?? t.method}
                      {order ? ` · ${order}` : ''}
                    </span>
                  </span>
                  {canEdit && (
                    <TipRowActions
                      tipId={t.id}
                      amount={formatMoney(t.amount_cents)}
                      providerId={t.provider_id}
                      staff={staff}
                      throughStripe={!!t.stripe_payment_intent_id}
                    />
                  )}
                </li>
              )
            })}
          </ul>
          {rows.length === 200 && (
            <p className="mt-3 text-xs text-[var(--color-muted)]">
              Showing the latest 200. Older tips are in the Tips report.
            </p>
          )}
        </Panel>
      )}
    </div>
  )
}
