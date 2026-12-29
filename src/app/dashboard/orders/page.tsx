import { ButtonLink } from '@/components/ui/button'
import { AlertTriangle, ChevronDown, Globe, Package, PenLine, Scissors, Store } from 'lucide-react'
import { createClient } from '@/lib/supabase/server'
import { Badge } from '@/components/ui/badge'
import { EmptyState, PageHeader, StatTile } from '@/components/ui/dashboard'
import { OrderStatusControl } from '@/components/shared/OrderStatusControl'
import { ItemizeOrder, type ItemizeOption } from '@/components/shared/ItemizeOrder'
import { OrdersFilterPills } from '@/components/shared/OrdersFilterPills'
import { formatMoney } from '@/lib/utils'
import { addMinutes, formatDateTimeInTimeZone, requestNow } from '@/lib/time'
import { CARD_MATCH_WINDOW_MINUTES } from '@/lib/till-ticket'
import {
  isFrontDesk,
  isManager,
  type AppointmentStatus,
  type FulfillmentMethod,
  type OrderStatus,
  type UserRole,
} from '@/types/database'
import {
  UnmatchedCardPayments,
  type AwaitingTicketOption,
  type UnmatchedRow,
} from '@/components/shared/UnmatchedCardPayments'

import { AwaitingSaleActions } from '@/components/shared/AwaitingSaleActions'
import { RefundSale } from '@/components/shared/RefundSale'
import { ExpandAllSales } from './ExpandAllSales'
import { RecordSalePayment, type SaleDue } from '@/components/shared/RecordSalePayment'
import { DeleteCancelledOrder } from '@/components/shared/DeleteCancelledOrder'
export const dynamic = 'force-dynamic'

const STUDIO_TZ = 'America/Los_Angeles'

interface Props {
  searchParams: Promise<{ view?: string }>
}

/** The filters over the one list of sales. */
const VIEWS = ['all', 'owed', 'fulfil', 'itemise'] as const

/**
 * `?view=` values from before the list was one list, so an old link or
 * bookmark still lands somewhere sensible.
 */
const LEGACY_VIEWS: Record<string, View> = { services: 'all', products: 'all' }

/** Online orders still waiting to be packed or handed over. */
const OPEN_STATUSES: OrderStatus[] = ['paid', 'fulfilling', 'ready_for_pickup']

/** How a payment's method reads to staff. */
const METHOD_LABEL: Record<string, string> = {
  card: 'Card',
  cash: 'Cash',
  gift_card: 'Gift card',
  package: 'Package',
  other: 'Other',
  apple_pay: 'Apple Pay',
  zelle: 'Zelle',
  paypal: 'PayPal',
  venmo: 'Venmo',
  cashapp: 'Cash App',
}
const STRIPE_CARD = 'Card via Stripe'

/** How an appointment's status reads as an outcome. */
const OUTCOME: Record<AppointmentStatus, { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' | 'accent' }> = {
  pending: { label: 'Awaiting confirmation', tone: 'warning' },
  confirmed: { label: 'Booked', tone: 'neutral' },
  checked_in: { label: 'In the room', tone: 'accent' },
  completed: { label: 'Showed up', tone: 'success' },
  no_show: { label: 'No-show', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
}

/**
 * Everything the studio has sold, and what is still owed on it, as one list.
 *
 * A sale is whatever happened at once: a booked visit, a web order, or a till
 * sale, which the database stores as the visit for its treatments plus an
 * order for its products and any custom amount (linked by
 * orders.appointment_id). Those two halves read here as one row, so a card
 * charge typed in as a custom amount for a facial sits with the facial rather
 * than under "products". Filters narrow the list; they do not split it.
 *
 * Balances are computed from `payments` rather than read off a flag. The
 * payments are the evidence, and a stored balance drifts the moment anything is
 * refunded.
 */
export default async function DashboardOrdersPage({ searchParams }: Props) {
  const { view } = await searchParams
  const active: View = (VIEWS as readonly string[]).includes(view ?? '')
    ? (view as View)
    : (LEGACY_VIEWS[view ?? ''] ?? 'all')

  const supabase = await createClient()

  // Card payments from the Stripe app the webhook could not match (090).
  // Front desk and up read them (RLS); a manager may dismiss one.
  const {
    data: { user },
  } = await supabase.auth.getUser()
  const { data: me } = user
    ? await supabase.from('profiles').select('role').eq('id', user.id).maybeSingle()
    : { data: null }
  const role = (me?.role ?? null) as UserRole | null
  let unmatched: UnmatchedRow[] = []
  let awaitingTickets: AwaitingTicketOption[] = []
  // Visits and orders a till sale is waiting on a card payment for, so Owed
  // can say so rather than chase them.
  const awaitingCard = { appointments: new Set<string>(), orders: new Set<number>() }
  // The waiting ticket behind each of those, so the row can cancel it or reopen its payment page.
  const ticketFor = new Map<string, { id: number; url: string | null }>()
  if (role && isFrontDesk(role)) {
    // Let go of Stripe app sales nobody charged (five minutes past their
    // time); the function checks the role and fixes the grace itself.
    await supabase.rpc('expire_overdue_till_tickets')
    const { data: open } = await supabase
      .from('till_tickets')
      .select('id, appointment_id, order_id, stripe_checkout_url')
      .eq('status', 'awaiting')
      .limit(200)
    for (const t of open ?? []) {
      if (t.appointment_id) {
        awaitingCard.appointments.add(t.appointment_id)
        ticketFor.set(`a:${t.appointment_id}`, { id: t.id, url: t.stripe_checkout_url })
      }
      if (t.order_id) {
        awaitingCard.orders.add(t.order_id)
        ticketFor.set(`o:${t.order_id}`, { id: t.id, url: t.stripe_checkout_url })
      }
    }
    const { data: parked } = await supabase
      .from('stripe_unmatched_payments')
      .select('id, stripe_payment_intent_id, kind, amount_cents, description, paid_at, reason')
      .is('matched_ticket_id', null)
      .is('dismissed_at', null)
      .order('paid_at', { ascending: false })
      .limit(50)
    unmatched = (parked ?? []).map((u) => ({
      id: u.id,
      payment_intent_id: u.stripe_payment_intent_id,
      amount_cents: u.amount_cents,
      description: u.description,
      paid_at: u.paid_at,
      kind: u.kind,
      reason: u.reason,
    }))
    if (unmatched.length > 0) {
      const { data: waiting } = await supabase
        .from('till_tickets')
        .select('id, amount_cents, created_at, status, guest_name, profiles!till_tickets_client_id_fkey(first_name, last_name)')
        // Awaiting, or let go in the last day: a payment that landed
        // just after its sale lapsed can still be matched (and revives it).
        .in('status', ['awaiting', 'expired'])
        .eq('method', 'stripe_app')
        .gte('created_at', addMinutes(new Date(requestNow()), -CARD_MATCH_WINDOW_MINUTES).toISOString())
        .in('amount_cents', [...new Set(unmatched.filter((u) => u.kind === 'payment').map((u) => u.amount_cents))])
        .order('created_at', { ascending: false })
        .limit(50)
      awaitingTickets = (waiting ?? []).map((t) => {
        const p = t.profiles as { first_name: string | null; last_name: string | null } | null
        const n = p ? `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim() : ''
        return {
          id: t.id,
          amount_cents: t.amount_cents,
          created_at: t.created_at,
          who: `${n || t.guest_name || 'Walk-in'}${t.status === 'expired' ? ' (lapsed)' : ''}`,
        }
      })
    }
  }

  const [{ data: orders }, { data: appointments }, { data: payments }] = await Promise.all([
    supabase
      .from('orders')
      .select(
        'id, order_number, status, channel, payment_method, fulfillment, total_cents, discount_cents, discount_source, deal_discount_cents, promo_code, created_at, paid_at, guest_name, guest_email, client_id, appointment_id, stripe_payment_intent_id, profiles!orders_client_id_fkey(first_name, last_name), order_items(id, name_snapshot, qty, kind, unit_price_cents)'
      )
      .neq('status', 'cart')
      .order('created_at', { ascending: false })
      .limit(200),
    supabase
      .from('appointments')
      .select(
        'id, starts_at, status, source, total_cents, deposit_cents, deposit_status, client_id, guest_first_name, guest_last_name, profiles!appointments_client_id_fkey(first_name, last_name), appointment_services(name_snapshot, sort_order)'
      )
      // An unpaid hold is not a sale, or a balance, until it is a request (080).
      .not('requested_at', 'is', null)
      .order('starts_at', { ascending: false })
      .limit(200),
    supabase
      .from('payments')
      .select('amount_cents, order_id, appointment_id, status, method, stripe_payment_intent_id')
      .eq('status', 'succeeded')
      // Newest first, so the cap drops the oldest rather than an arbitrary few.
      .order('created_at', { ascending: false })
      .limit(2000),
  ])

  // Roll payments up once, rather than a query per row: what was taken, and
  // how. A payment carrying a Stripe intent went through Stripe, whatever
  // method the ledger filed it under.
  const paidByOrder = new Map<number, number>()
  const paidByAppointment = new Map<string, number>()
  const methodsByOrder = new Map<number, Set<string>>()
  const methodsByAppointment = new Map<string, Set<string>>()
  const addMethod = <K,>(map: Map<K, Set<string>>, key: K, label: string) => {
    const set = map.get(key) ?? new Set<string>()
    set.add(label)
    map.set(key, set)
  }
  // Card payments by what they paid for, so a manager can refund one from
  // its sale: intent to cents, per order and per visit.
  const cardByOrder = new Map<number, Map<string, number>>()
  const cardByAppointment = new Map<string, Map<string, number>>()
  const addCard = <K,>(map: Map<K, Map<string, number>>, key: K, intent: string, cents: number) => {
    const inner = map.get(key) ?? new Map<string, number>()
    inner.set(intent, (inner.get(intent) ?? 0) + cents)
    map.set(key, inner)
  }
  for (const p of payments ?? []) {
    const how = p.stripe_payment_intent_id ? STRIPE_CARD : (METHOD_LABEL[p.method] ?? p.method)
    if (p.stripe_payment_intent_id) {
      if (p.order_id) addCard(cardByOrder, p.order_id, p.stripe_payment_intent_id, p.amount_cents)
      else if (p.appointment_id) addCard(cardByAppointment, p.appointment_id, p.stripe_payment_intent_id, p.amount_cents)
    }
    if (p.order_id) {
      paidByOrder.set(p.order_id, (paidByOrder.get(p.order_id) ?? 0) + p.amount_cents)
      addMethod(methodsByOrder, p.order_id, how)
    }
    if (p.appointment_id) {
      paidByAppointment.set(
        p.appointment_id,
        (paidByAppointment.get(p.appointment_id) ?? 0) + p.amount_cents
      )
      addMethod(methodsByAppointment, p.appointment_id, how)
    }
  }

  const nameOf = (
    profile: { first_name: string | null; last_name: string | null } | null,
    fallback: string
  ) => {
    const n = profile ? `${profile.first_name ?? ''} ${profile.last_name ?? ''}`.trim() : ''
    return n || fallback
  }

  const orderRows = (orders ?? []).map((o) => {
    const taken = paidByOrder.get(o.id) ?? 0
    const billable = o.status !== 'cancelled' && o.status !== 'refunded'
    const items = (o.order_items ?? []) as {
      id: number
      name_snapshot: string
      qty: number
      kind: 'product' | 'custom' | 'service'
      unit_price_cents: number
    }[]
    return {
      ...o,
      who: nameOf(
        o.profiles as { first_name: string | null; last_name: string | null } | null,
        o.guest_name ?? o.guest_email ?? 'Guest'
      ),
      items,
      taken,
      balance: billable ? Math.max(o.total_cents - taken, 0) : 0,
      // Counter sales rung up as a typed-in amount and not yet (fully) itemised.
      openCents:
        o.status === 'completed' && o.channel === 'in_store'
          ? items.filter((i) => i.kind === 'custom').reduce((s, i) => s + i.unit_price_cents * i.qty, 0)
          : 0,
      // Online orders still waiting to be packed or handed over.
      toShip: o.channel !== 'in_store' && OPEN_STATUSES.includes(o.status as OrderStatus),
    }
  })
  type OrderRow = (typeof orderRows)[number]

  const appointmentRows = (appointments ?? []).map((a) => {
    const taken = paidByAppointment.get(a.id) ?? 0
    // A treatment that did not happen is not billed. A forfeited deposit has
    // already been taken and stays taken.
    const billable = a.status !== 'cancelled' && a.status !== 'no_show'
    return {
      ...a,
      who: nameOf(
        a.profiles as { first_name: string | null; last_name: string | null } | null,
        `${a.guest_first_name ?? ''} ${a.guest_last_name ?? ''}`.trim() || 'Guest'
      ),
      services: ((a.appointment_services ?? []) as { name_snapshot: string; sort_order: number }[])
        .sort((x, y) => x.sort_order - y.sort_order)
        .map((s) => s.name_snapshot),
      taken,
      balance: billable ? Math.max(a.total_cents - taken, 0) : 0,
      billable,
    }
  })
  type AppointmentRow = (typeof appointmentRows)[number]

  // One sale per visit, carrying any order the till hung off it
  // (orders.appointment_id), and one per order that stands alone. Merged in
  // memory from the three bounded reads above. An order whose visit is outside
  // the loaded window stands alone but still links to that visit.
  const ordersByAppointment = new Map<string, OrderRow[]>()
  for (const o of orderRows) {
    if (!o.appointment_id) continue
    const list = ordersByAppointment.get(o.appointment_id) ?? []
    list.push(o)
    ordersByAppointment.set(o.appointment_id, list)
  }
  const loadedAppointments = new Set(appointmentRows.map((a) => a.id))

  // Tips (100) sit on their own book, beside the sale and not in its total.
  // Front desk reads them; before 100 is run the read errors and none show.
  const { data: tipRows } = await supabase
    .from('tips')
    .select('amount_cents, order_id, appointment_id')
    .order('received_at', { ascending: false })
    .limit(2000)
  const tipByOrder = new Map<number, number>()
  const tipByAppointment = new Map<string, number>()
  for (const t of tipRows ?? []) {
    if (t.order_id !== null) tipByOrder.set(t.order_id, (tipByOrder.get(t.order_id) ?? 0) + t.amount_cents)
    else if (t.appointment_id)
      tipByAppointment.set(t.appointment_id, (tipByAppointment.get(t.appointment_id) ?? 0) + t.amount_cents)
  }

  // What has gone back. Refund rows are negative and filed as 'refunded', so
  // the takings above never saw them.
  const { data: refundRows } = await supabase
    .from('payments')
    .select('amount_cents, order_id, appointment_id')
    .eq('kind', 'refund')
    .order('created_at', { ascending: false })
    .limit(2000)
  const refundedByOrder = new Map<number, number>()
  const refundedByAppointment = new Map<string, number>()
  for (const r of refundRows ?? []) {
    if (r.order_id) refundedByOrder.set(r.order_id, (refundedByOrder.get(r.order_id) ?? 0) - r.amount_cents)
    else if (r.appointment_id)
      refundedByAppointment.set(r.appointment_id, (refundedByAppointment.get(r.appointment_id) ?? 0) - r.amount_cents)
  }

  const toSale = (visit: AppointmentRow | null, linked: OrderRow[]): Sale => {
    const card = new Map<string, number>()
    const addAll = (m: Map<string, number> | undefined) =>
      m?.forEach((cents, intent) => card.set(intent, (card.get(intent) ?? 0) + cents))
    if (visit) addAll(cardByAppointment.get(visit.id))
    for (const o of linked) addAll(cardByOrder.get(o.id))
    const services = [...(visit?.services ?? [])]
    const products: { name: string; qty: number }[] = []
    const custom: { description: string; cents: number }[] = []
    for (const o of linked) {
      for (const i of o.items) {
        if (i.kind === 'service') services.push(i.qty > 1 ? `${i.name_snapshot} ×${i.qty}` : i.name_snapshot)
        else if (i.kind === 'product') products.push({ name: i.name_snapshot, qty: i.qty })
        else custom.push({ description: i.name_snapshot, cents: i.unit_price_cents * i.qty })
      }
    }
    const paidWith = new Set<string>(visit ? (methodsByAppointment.get(visit.id) ?? []) : [])
    for (const o of linked) {
      const seen = methodsByOrder.get(o.id)
      if (seen && seen.size > 0) seen.forEach((m) => paidWith.add(m))
      else if (o.status === 'cancelled') continue // never paid: no method to show
      else if (o.stripe_payment_intent_id) paidWith.add(STRIPE_CARD)
      else if (o.payment_method) paidWith.add(METHOD_LABEL[o.payment_method] ?? o.payment_method)
    }
    const first = linked[0]
    return {
      key: visit ? visit.id : `o${first.id}`,
      at: Date.parse(visit ? visit.starts_at : first.created_at),
      who: visit?.who ?? first.who,
      visit,
      appointmentId: visit?.id ?? first.appointment_id,
      orders: linked,
      services,
      products,
      custom,
      total: (visit?.total_cents ?? 0) + linked.reduce((s, o) => s + o.total_cents, 0),
      taken: (visit?.taken ?? 0) + linked.reduce((s, o) => s + o.taken, 0),
      balance: (visit?.balance ?? 0) + linked.reduce((s, o) => s + o.balance, 0),
      paidWith: [...paidWith],
      openCents: linked.reduce((s, o) => s + o.openCents, 0),
      toShip: linked.some((o) => o.toShip),
      // What each part still owes, for recording a payment from the row. An
      // order still waiting on its own checkout is not taken by hand.
      dues: [
        ...(visit && visit.balance > 0
          ? [{ kind: 'visit' as const, appointmentId: visit.id, cents: visit.balance, totalCents: visit.total_cents, takenCents: visit.taken }]
          : []),
        ...linked
          .filter((o) => o.balance > 0 && o.status !== 'pending_payment')
          .map((o) => ({ kind: 'order' as const, orderId: o.id, cents: o.balance })),
      ],
      refunded:
        (visit ? (refundedByAppointment.get(visit.id) ?? 0) : 0) +
        linked.reduce((sum, o) => sum + (refundedByOrder.get(o.id) ?? 0), 0),
      cardPayments: [...card].map(([intentId, cents]) => ({ intentId, cents })),
      tip:
        (visit ? (tipByAppointment.get(visit.id) ?? 0) : 0) +
        linked.reduce((sum, o) => sum + (tipByOrder.get(o.id) ?? 0), 0),
      awaitingCard:
        (visit !== null && awaitingCard.appointments.has(visit.id)) ||
        linked.some((o) => awaitingCard.orders.has(o.id)),
      ticket:
        (visit !== null ? ticketFor.get(`a:${visit.id}`) : undefined) ??
        linked.map((o) => ticketFor.get(`o:${o.id}`)).find(Boolean) ??
        null,
    }
  }

  const sales: Sale[] = [
    ...appointmentRows.map((a) => toSale(a, ordersByAppointment.get(a.id) ?? [])),
    ...orderRows
      .filter((o) => !o.appointment_id || !loadedAppointments.has(o.appointment_id))
      .map((o) => toSale(null, [o])),
  ].sort((x, y) => y.at - x.at)

  const owed = sales.filter((s) => s.balance > 0)
  const toShip = sales.filter((s) => s.toShip)
  const toItemise = sales.filter((s) => s.openCents > 0)
  const visible =
    active === 'owed' ? owed : active === 'fulfil' ? toShip : active === 'itemise' ? toItemise : sales

  // The picker for "Assign items": only fetched when a row on screen needs it.
  // A custom amount may have paid for a treatment as easily as a product, so
  // it offers both.
  let itemizeOptions: ItemizeOption[] = []
  if (visible.some((s) => s.openCents > 0)) {
    const [{ data: products }, { data: services }] = await Promise.all([
      supabase
        .from('products')
        .select('id, name, price_cents, stock_qty')
        .eq('is_active', true)
        .eq('is_retail', true)
        .is('archived_at', null)
        .gt('price_cents', 0)
        .order('name'),
      supabase.from('services').select('id, name, price_cents').eq('is_active', true).order('sort_order'),
    ])
    itemizeOptions = [
      ...(products ?? []).map((p) => ({
        key: `p:${p.id}`,
        name: p.name,
        price_cents: p.price_cents,
        kind: 'product' as const,
        stock: Number(p.stock_qty),
      })),
      ...(services ?? []).map((s) => ({
        key: `s:${s.id}`,
        name: s.name,
        price_cents: s.price_cents,
        kind: 'service' as const,
      })),
    ]
  }

  const totalOwed = owed.reduce((s, x) => s + x.balance, 0)

  // Money actually taken, which is what "sold" means at the end of a day. Each
  // payment counts once, even when it names both a visit and an order.
  const loadedOrders = new Set(orderRows.map((o) => o.id))
  let takenOnVisits = 0
  let takenOnOrders = 0
  for (const p of payments ?? []) {
    if (p.appointment_id && loadedAppointments.has(p.appointment_id)) takenOnVisits += p.amount_cents
    else if (p.order_id && loadedOrders.has(p.order_id)) takenOnOrders += p.amount_cents
  }

  const showed = appointmentRows.filter((a) => a.status === 'completed').length
  const noShows = appointmentRows.filter((a) => a.status === 'no_show').length

  const pills = [
    { value: 'all', label: 'All' },
    { value: 'owed', label: 'Owed', count: owed.length },
    { value: 'fulfil', label: 'To ship', count: toShip.length },
    { value: 'itemise', label: 'Not itemised', count: toItemise.length },
  ]

  const emptyCopy: Record<View, string> = {
    all: 'Nothing sold yet.',
    owed: 'Nothing outstanding. Everything sold has been paid for.',
    fulfil: 'Nothing waiting. In-studio sales are handed over as they are rung up.',
    itemise: 'Every custom amount has been put against services or products.',
  }

  return (
    <div>
      <PageHeader
        title="Orders"
        lede="Everything sold, treatments and products, newest first, and what is still outstanding on it."
      />

      {unmatched.length > 0 && (
        <UnmatchedCardPayments
          rows={unmatched}
          tickets={awaitingTickets}
          canDismiss={!!role && isManager(role)}
        />
      )}

      <div className="mt-8 grid gap-3 sm:grid-cols-3">
        <StatTile
          label="Taken"
          value={formatMoney(takenOnVisits + takenOnOrders)}
          hint={`${formatMoney(takenOnVisits)} on visits · ${formatMoney(takenOnOrders)} on till and online sales`}
        />
        <StatTile
          label="Outstanding"
          value={
            totalOwed > 0 ? (
              <span className="text-amber-700 dark:text-amber-400">
                <AlertTriangle className="mr-1.5 inline h-5 w-5 align-baseline" strokeWidth={2} aria-hidden />
                {formatMoney(totalOwed)}
              </span>
            ) : (
              formatMoney(totalOwed)
            )
          }
        />
        <StatTile label="Showed / no-show" value={`${showed} / ${noShows}`} />
      </div>

      <div className="mt-10">
        <OrdersFilterPills options={pills} value={active} />
      </div>

      <div className="mt-6">
        {visible.length === 0 ? (
          <EmptyState title={emptyCopy[active]} />
        ) : (
          <>
          <div className="mb-2 flex justify-end">
            <ExpandAllSales />
          </div>
          <ul className="divide-y divide-[var(--color-border)] border-y border-[var(--color-border)]">
            {visible.map((s) => (
              <SaleRow
                key={s.key}
                sale={s}
                itemizeOptions={itemizeOptions}
                canDelete={!!role && isManager(role)}
              />
            ))}
          </ul>
          </>
        )}
      </div>
    </div>
  )
}

type View = (typeof VIEWS)[number]

interface SaleOrder {
  /** Money already taken on this order, cents. */
  taken: number
  id: number
  order_number: string | null
  status: string
  channel: 'online' | 'in_store'
  fulfillment: FulfillmentMethod
  openCents: number
  toShip: boolean
  discount_cents: number
  discount_source: string | null
  deal_discount_cents: number
  promo_code: string | null
}

interface Sale {
  key: string
  /** Epoch ms: the visit's start, or the order's creation for a sale with no visit. */
  at: number
  who: string
  visit: {
    id: string
    status: string
    deposit_cents: number
    deposit_status: string
    billable: boolean
  } | null
  /** The visit to link to, even when it fell outside the loaded window. */
  appointmentId: string | null
  orders: SaleOrder[]
  services: string[]
  products: { name: string; qty: number }[]
  custom: { description: string; cents: number }[]
  total: number
  taken: number
  balance: number
  paidWith: string[]
  openCents: number
  toShip: boolean
  /** Tips taken with this sale, in cents. Beside the total, never in it. */
  tip: number
  /** What has been refunded on this sale, in cents. */
  refunded: number
  /** What each part still owes, for the Record payment form. */
  dues: SaleDue[]
  /** The Stripe card payments behind it, for a manager's Refund button. */
  cardPayments: { intentId: string; cents: number }[]
  awaitingCard: boolean
  ticket: { id: number; url: string | null } | null
}

function orderTone(status: string): 'success' | 'danger' | 'warning' {
  return status === 'completed'
    ? 'success'
    : status === 'cancelled' || status === 'refunded'
      ? 'danger'
      : 'warning'
}

function SaleRow({
  sale: s,
  itemizeOptions,
  canDelete,
}: {
  sale: Sale
  itemizeOptions: ItemizeOption[]
  /** Manager and up: remove a cancelled sale that took no money. */
  canDelete: boolean
}) {
  const outcome = s.visit ? OUTCOME[s.visit.status as AppointmentStatus] : null
  // One line for the closed row: what was sold, in the order it reads.
  const brief = [
    ...s.services,
    ...s.products.map((p) => `${p.name} ×${p.qty}`),
    ...s.custom.map((c) => c.description || 'Custom amount'),
  ].join(', ')
  const deletable = canDelete ? s.orders.filter((o) => o.status === 'cancelled' && o.taken === 0) : []
  const refundable = canDelete && s.cardPayments.length > 0
  return (
    <li className="py-1">
      {/* Closed, a row is a summary and nothing on it can change the sale.
          Everything that can (a refund above all) is one deliberate click
          further in. Native details: it opens without any script. */}
      <details data-sale className="group">
        <summary className="flex cursor-pointer list-none flex-wrap items-start gap-x-6 gap-y-3 py-4 hover:bg-[var(--color-surface)] [&::-webkit-details-marker]:hidden">
          <span className="label-caps w-36 shrink-0 pt-1 text-[var(--color-muted)]">
            {formatDateTimeInTimeZone(new Date(s.at), STUDIO_TZ)}
          </span>

          <span className="block min-w-0 flex-1 basis-64">
            <span className="block">
              {s.who}
              {s.orders.map((o) => (
                <span key={o.id} className="ml-2 text-xs text-[var(--color-muted)]">
                  {o.order_number ?? `#${o.id}`}
                </span>
              ))}
            </span>
            {brief && (
              <span className="mt-1 block truncate text-sm text-[var(--color-muted)] group-open:hidden">
                {brief}
              </span>
            )}
            {s.refunded > 0 && (
              <span className="mt-1 block text-xs text-amber-700 dark:text-amber-400">
                Refunded {formatMoney(s.refunded)}
              </span>
            )}
          </span>

          <span className="flex flex-wrap items-center gap-2">
            {outcome && <Badge tone={outcome.tone}>{outcome.label}</Badge>}
            {s.visit && s.visit.deposit_cents > 0 && (
              <Badge tone={s.visit.deposit_status === 'paid' ? 'success' : 'warning'}>
                Deposit {s.visit.deposit_status}
              </Badge>
            )}
            {s.orders.map((o) => (
              <span key={o.id} className="contents">
                {o.channel === 'online' && (
                  <Badge tone="neutral">
                    <Globe className="h-3 w-3" strokeWidth={2} aria-hidden />
                    Online
                  </Badge>
                )}
                {(o.channel === 'online' || o.status !== 'completed') && (
                  <Badge tone={orderTone(o.status)}>{o.status.replaceAll('_', ' ')}</Badge>
                )}
              </span>
            ))}
            {s.orders.length > 0 && s.orders.every((o) => o.channel === 'in_store') && !s.visit && (
              <Badge tone="accent">
                <Store className="h-3 w-3" strokeWidth={2} aria-hidden />
                In studio
              </Badge>
            )}
            {s.awaitingCard && <Badge tone="accent">Awaiting card payment</Badge>}
            {s.balance === 0 && s.total > 0 && s.taken >= s.total && <Badge tone="success">Paid in full</Badge>}
          </span>

          <span className="w-28 text-right tabular-nums">
            {formatMoney(s.total)}
            {s.balance > 0 && (
              <span className="block text-xs text-amber-700 dark:text-amber-400">
                {formatMoney(s.balance)} due
              </span>
            )}
            {s.balance > 0 && s.taken > 0 && (
              <span className="block text-xs text-[var(--color-muted)]">{formatMoney(s.taken)} taken</span>
            )}
          </span>

          <ChevronDown
            className="mt-1 h-4 w-4 shrink-0 text-[var(--color-muted)] transition-transform group-open:rotate-180"
            strokeWidth={1.75}
            aria-hidden
          />
        </summary>

        <div className="pb-5 sm:pl-42">
          <dl className="space-y-0.5 text-sm text-[var(--color-muted)]">
            {s.services.length > 0 && (
              <div className="flex gap-2">
                <dt className="flex shrink-0 items-center gap-1.5">
                  <Scissors className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden />
                  <span className="sr-only">Services</span>
                </dt>
                <dd className="min-w-0">{s.services.join(' + ')}</dd>
              </div>
            )}
            {s.products.length > 0 && (
              <div className="flex gap-2">
                <dt className="flex shrink-0 items-center gap-1.5">
                  <Package className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden />
                  <span className="sr-only">Products</span>
                </dt>
                <dd className="min-w-0">{s.products.map((p) => `${p.name} ×${p.qty}`).join(', ')}</dd>
              </div>
            )}
            {s.custom.map((c, i) => (
              <div key={i} className="flex gap-2">
                <dt className="flex shrink-0 items-center gap-1.5">
                  <PenLine className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden />
                  <span>Custom amount</span>
                </dt>
                <dd className="min-w-0">
                  <span className="tabular-nums">{formatMoney(c.cents)}</span>
                  {c.description && <span>: {c.description}</span>}
                </dd>
              </div>
            ))}
          </dl>

          {/* What came off, so a member perk or a deal can be checked after the
              sale. The deal's own cut is deal_discount_cents (068/086); anything
              above it on the same order is a manager's manual discount. */}
          {s.orders.map((o) => {
            const deal = o.discount_source ? o.deal_discount_cents || o.discount_cents : 0
            const manual = Math.max(o.discount_cents - deal, 0)
            if (deal <= 0 && manual <= 0) return null
            const dealLabel =
              o.discount_source === 'membership'
                ? 'Member perk'
                : o.discount_source === 'multibuy'
                  ? 'Multibuy deal'
                  : o.discount_source === 'coupon'
                    ? `Promo code${o.promo_code ? ` ${o.promo_code}` : ''}`
                    : 'Deal'
            return (
              <p key={`d${o.id}`} className="mt-1.5 flex flex-wrap gap-x-3 text-xs text-[var(--color-muted)]">
                {deal > 0 && (
                  <span className="text-emerald-800 dark:text-emerald-400">
                    {dealLabel} &minus;{formatMoney(deal)}
                  </span>
                )}
                {manual > 0 && <span>Discount &minus;{formatMoney(manual)}</span>}
              </p>
            )
          })}

          {/* The money, line by line. */}
          <dl className="mt-3 max-w-xs space-y-0.5 text-sm">
            <div className="flex justify-between gap-6">
              <dt className="text-[var(--color-muted)]">Total</dt>
              <dd className="tabular-nums">{formatMoney(s.total)}</dd>
            </div>
            <div className="flex justify-between gap-6">
              <dt className="text-[var(--color-muted)]">Taken</dt>
              <dd className="tabular-nums">{formatMoney(s.taken)}</dd>
            </div>
            {s.balance > 0 && (
              <div className="flex justify-between gap-6">
                <dt className="text-[var(--color-muted)]">Still due</dt>
                <dd className="tabular-nums text-amber-700 dark:text-amber-400">{formatMoney(s.balance)}</dd>
              </div>
            )}
            {s.tip > 0 && (
              <div className="flex justify-between gap-6">
                <dt className="text-[var(--color-muted)]">Tip, on top of the total</dt>
                <dd className="tabular-nums">{formatMoney(s.tip)}</dd>
              </div>
            )}
            {s.refunded > 0 && (
              <div className="flex justify-between gap-6">
                <dt className="text-[var(--color-muted)]">Refunded</dt>
                <dd className="tabular-nums text-amber-700 dark:text-amber-400">
                  &minus;{formatMoney(s.refunded)}
                </dd>
              </div>
            )}
          </dl>

          {s.paidWith.length > 0 && (
            <p className="mt-2 text-xs text-[var(--color-muted)]">Paid by {s.paidWith.join(', ')}</p>
          )}

          <div className="mt-4 flex flex-wrap items-start gap-2">
            {/* A card payment already on its way would land on top of this. */}
            {s.dues.length > 0 && !s.awaitingCard && <RecordSalePayment dues={s.dues} />}
            {s.appointmentId && (
              <ButtonLink href={`/dashboard/appointments/${s.appointmentId}`} variant="subtle" size="sm">
                Open the visit
              </ButtonLink>
            )}
            {deletable.map((o) => (
              <DeleteCancelledOrder key={`x${o.id}`} orderId={o.id} label={o.order_number ?? `#${o.id}`} />
            ))}
            {refundable && <RefundSale payments={s.cardPayments} />}
          </div>
        </div>
      </details>

      {/* Work waiting on this sale stays in view whether or not it is open. */}
      {s.awaitingCard && s.ticket && (
        <div className="pb-4 sm:pl-42">
          <AwaitingSaleActions ticketId={s.ticket.id} checkoutUrl={s.ticket.url} />
        </div>
      )}

      {s.orders
        .filter((o) => o.toShip)
        .map((o) => (
          <div key={`ship${o.id}`} className="flex w-full flex-wrap items-center gap-3 pb-4 sm:pl-42">
            <Badge tone="neutral">{o.fulfillment === 'pickup' ? 'Pickup' : 'Ship'}</Badge>
            <OrderStatusControl orderId={o.id} status={o.status as OrderStatus} fulfillment={o.fulfillment} />
          </div>
        ))}

      {s.orders
        .filter((o) => o.openCents > 0)
        .map((o) => (
          <div key={`open${o.id}`} className="flex w-full flex-wrap items-center gap-3 pb-4 sm:pl-42">
            <Badge tone="warning">{formatMoney(o.openCents)} not itemised</Badge>
            <ItemizeOrder orderId={o.id} openCents={o.openCents} options={itemizeOptions} />
          </div>
        ))}
    </li>
  )
}
