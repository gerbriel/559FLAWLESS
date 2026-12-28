import type { SupabaseClient } from '@supabase/supabase-js'
import type Stripe from 'stripe'
import type { Database } from '@/types/database'
import { getStripe } from '@/lib/stripe'

type Admin = SupabaseClient<Database>

/**
 * One thing a card payment paid for, and how much of it can still go back.
 * A till sale's single payment can cover an order (products), a visit
 * (treatments) and a tip; each is refunded, and recorded, on its own.
 */
export interface RefundPart {
  /** `o:<order id>`, `a:<appointment id>` or `tip`. */
  key: string
  kind: 'order' | 'visit' | 'tip'
  label: string
  paidCents: number
  refundedCents: number
  refundableCents: number
  orderId: number | null
  appointmentId: string | null
  clientId: string | null
  /** An order part with products on it: they can go back on the shelf. */
  hasProducts: boolean
}

export interface Refundable {
  intentId: string
  chargeId: string
  chargedCents: number
  /** What Stripe says has not been refunded yet. The hard ceiling. */
  remainingCents: number
  /** "Visa ending 4242", when Stripe says. */
  card: string | null
  parts: RefundPart[]
}

export type RefundableOutcome =
  | { ok: true; refundable: Refundable }
  | { ok: false; status: number; message: string }

const SOLD = ['paid', 'fulfilling', 'ready_for_pickup', 'shipped', 'completed'] as const
export const SOLD_ORDER_STATUSES: readonly string[] = SOLD

function cardLabel(charge: Stripe.Charge): string | null {
  const d = charge.payment_method_details
  const card = d?.card ?? d?.card_present ?? null
  if (!card?.last4) return null
  const brand = card.brand ? card.brand.charAt(0).toUpperCase() + card.brand.slice(1) : 'Card'
  return `${brand} ending ${card.last4}`
}

/**
 * What a card payment paid for and what is left to refund, from the ledger
 * and from Stripe together. Stripe's figure is the ceiling on the total; the
 * ledger says how it splits. Read-only.
 */
export async function loadRefundable(admin: Admin, intentId: string): Promise<RefundableOutcome> {
  const [paid, refunds, tips] = await Promise.all([
    admin
      .from('payments')
      .select('order_id, appointment_id, client_id, amount_cents')
      .eq('stripe_payment_intent_id', intentId)
      .neq('kind', 'refund')
      .eq('status', 'succeeded'),
    admin
      .from('payments')
      .select('order_id, appointment_id, amount_cents')
      .eq('stripe_payment_intent_id', intentId)
      .eq('kind', 'refund'),
    admin.from('tips').select('amount_cents, client_id').eq('stripe_payment_intent_id', intentId),
  ])
  if (paid.error || refunds.error) {
    return { ok: false, status: 500, message: 'Could not read that payment.' }
  }

  const partKey = (r: { order_id: number | null; appointment_id: string | null }) =>
    r.order_id !== null ? `o:${r.order_id}` : r.appointment_id ? `a:${r.appointment_id}` : null

  const parts = new Map<string, RefundPart>()
  for (const r of paid.data ?? []) {
    const key = partKey(r)
    if (!key) continue
    const part =
      parts.get(key) ??
      ({
        key,
        kind: r.order_id !== null ? 'order' : 'visit',
        label: r.order_id !== null ? 'Products' : 'Treatment',
        paidCents: 0,
        refundedCents: 0,
        refundableCents: 0,
        orderId: r.order_id,
        appointmentId: r.order_id !== null ? null : r.appointment_id,
        clientId: r.client_id,
        hasProducts: false,
      } satisfies RefundPart)
    part.paidCents += r.amount_cents
    parts.set(key, part)
  }
  for (const r of refunds.data ?? []) {
    const key = partKey(r)
    const part = key ? parts.get(key) : undefined
    // Refund rows are negative.
    if (part) part.refundedCents += -r.amount_cents
  }

  const orderIds = [...parts.values()].flatMap((p) => (p.orderId !== null ? [p.orderId] : []))
  if (orderIds.length > 0) {
    const [{ data: orders }, { data: items }] = await Promise.all([
      admin.from('orders').select('id, order_number').in('id', orderIds),
      admin.from('order_items').select('order_id, product_id').in('order_id', orderIds).not('product_id', 'is', null),
    ])
    for (const part of parts.values()) {
      if (part.orderId === null) continue
      const number = orders?.find((o) => o.id === part.orderId)?.order_number
      part.label = number ? `Order ${number}` : 'Order'
      part.hasProducts = (items ?? []).some((i) => i.order_id === part.orderId)
    }
  }

  // The tips book may be absent on an old database; then there is no tip part.
  const tipCents = (tips.data ?? []).reduce((sum, t) => sum + t.amount_cents, 0)
  if (tipCents > 0) {
    parts.set('tip', {
      key: 'tip',
      kind: 'tip',
      label: 'Tip',
      paidCents: tipCents,
      refundedCents: 0,
      refundableCents: 0,
      orderId: null,
      appointmentId: null,
      clientId: tips.data?.[0]?.client_id ?? null,
      hasProducts: false,
    })
  }

  let charge: Stripe.Charge
  try {
    const intent = await getStripe().paymentIntents.retrieve(intentId, { expand: ['latest_charge'] })
    if (intent.status !== 'succeeded' || !intent.latest_charge || typeof intent.latest_charge === 'string') {
      return { ok: false, status: 409, message: 'Stripe has no completed charge for that payment.' }
    }
    charge = intent.latest_charge
    if (!charge.paid || !charge.captured) {
      return { ok: false, status: 409, message: 'Stripe has no completed charge for that payment.' }
    }
  } catch {
    return { ok: false, status: 502, message: 'Could not reach Stripe to check that payment.' }
  }

  const remainingCents = Math.max(charge.amount - (charge.amount_refunded ?? 0), 0)
  const list = [...parts.values()]
  for (const part of list) {
    part.refundableCents = Math.min(Math.max(part.paidCents - part.refundedCents, 0), remainingCents)
  }

  return {
    ok: true,
    refundable: {
      intentId,
      chargeId: charge.id,
      chargedCents: charge.amount,
      remainingCents,
      card: cardLabel(charge),
      // Order, then treatment, then tip.
      parts: list.sort((a, b) => 'ovt'.indexOf(a.kind[0]) - 'ovt'.indexOf(b.kind[0])),
    },
  }
}
