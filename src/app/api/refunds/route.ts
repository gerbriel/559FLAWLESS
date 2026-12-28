import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import type Stripe from 'stripe'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { logError } from '@/lib/log-error'
import { getStripe, stripeConfigured } from '@/lib/stripe'
import { loadRefundable, SOLD_ORDER_STATUSES } from '@/lib/refunds'
import { formatMoney } from '@/lib/utils'
import { isManager } from '@/types/database'

export const dynamic = 'force-dynamic'

/**
 * Refund a card payment from inside the app. Manager and admin only.
 *
 * GET  ?intent=pi_...  what that payment paid for and what can still go back.
 * POST                  issue the refund at Stripe and record it.
 *
 * What keeps it from going wrong:
 *   * the role is checked here, on the server, every time;
 *   * every amount is re-derived here: Stripe says how much of the charge is
 *     left, the ledger says how it splits, and nothing above either is sent;
 *   * the total must equal the figure the manager typed to confirm;
 *   * each part goes to Stripe with an idempotency key built from the
 *     dialog's one-time key, so a double tap or a retry is the same refund,
 *     not a second one;
 *   * the ledger row is keyed on Stripe's refund id (unique), the same row
 *     the webhook would write, so the two can never both land;
 *   * every refund carries the request key, so a request that died after
 *     Stripe refunded but before the books were written is finished, not
 *     refused, when it is sent again.
 *
 * A refund is one Stripe refund per part (order, visit, tip), so each is
 * recorded against the right thing. A tip never touches the payments ledger:
 * it comes off the tips book, and the webhook skips refunds marked as tips.
 */
async function manager() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { response: NextResponse.json({ error: 'unauthorized' }, { status: 401 }) }
  const { data: me } = await supabase
    .from('profiles')
    .select('role, suspended_at, first_name, last_name')
    .eq('id', user.id)
    .maybeSingle()
  if (!me || me.suspended_at || !isManager(me.role)) {
    return {
      response: NextResponse.json(
        { error: 'forbidden', message: 'Only a manager can issue a refund.' },
        { status: 403 }
      ),
    }
  }
  const name = `${me.first_name ?? ''} ${me.last_name ?? ''}`.trim() || 'A manager'
  return { supabase, userId: user.id, name }
}

const INTENT = /^pi_[A-Za-z0-9_]{6,}$/

export async function GET(request: NextRequest) {
  const who = await manager()
  if ('response' in who) return who.response
  const intentId = request.nextUrl.searchParams.get('intent') ?? ''
  if (!INTENT.test(intentId)) {
    return NextResponse.json({ error: 'invalid_request', message: 'That is not a card payment.' }, { status: 400 })
  }
  if (!stripeConfigured()) {
    return NextResponse.json({ error: 'stripe_not_configured', message: 'Stripe is not set up.' }, { status: 503 })
  }
  const outcome = await loadRefundable(createAdminClient(), intentId)
  if (!outcome.ok) return NextResponse.json({ error: 'not_refundable', message: outcome.message }, { status: outcome.status })
  return NextResponse.json({ ok: true, refundable: outcome.refundable })
}

const REASONS = ['requested_by_customer', 'duplicate', 'fraudulent'] as const

const RefundSchema = z.object({
  /** Made once when the dialog opens; the same key is the same refund. */
  key: z.string().uuid(),
  intentId: z.string().regex(INTENT),
  parts: z
    .array(z.object({ key: z.string().min(1).max(60), amountCents: z.number().int().positive() }))
    .min(1)
    .max(6),
  /** The total the manager typed to confirm, in cents. */
  confirmCents: z.number().int().positive(),
  reason: z.enum(REASONS),
  note: z.string().trim().min(3).max(300),
  /** Put an order's products back on the shelf when it is refunded in full. */
  restock: z.boolean().default(false),
})

export async function POST(request: NextRequest) {
  const who = await manager()
  if ('response' in who) return who.response
  const { supabase, userId, name } = who

  const parsed = RefundSchema.safeParse(await request.json().catch(() => null))
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'invalid_request', message: 'Check the amounts and give a reason, then try again.' },
      { status: 400 }
    )
  }
  const { key, intentId, parts: asked, confirmCents, reason, note, restock } = parsed.data
  if (!stripeConfigured()) {
    return NextResponse.json({ error: 'stripe_not_configured', message: 'Stripe is not set up.' }, { status: 503 })
  }
  if (new Set(asked.map((p) => p.key)).size !== asked.length) {
    return NextResponse.json({ error: 'invalid_request', message: 'Each part can be refunded once per request.' }, { status: 400 })
  }

  const admin = createAdminClient()
  const outcome = await loadRefundable(admin, intentId)
  if (!outcome.ok) return NextResponse.json({ error: 'not_refundable', message: outcome.message }, { status: outcome.status })
  const { refundable } = outcome

  const total = asked.reduce((sum, p) => sum + p.amountCents, 0)
  if (total !== confirmCents) {
    return NextResponse.json(
      { error: 'confirm_mismatch', message: 'The amount typed to confirm does not match the refund.' },
      { status: 400 }
    )
  }

  // Refunds this same request already made at Stripe (it was sent before and
  // died, or timed out, partway). Those parts are not refunded again and not
  // measured against what is left; only their bookkeeping is finished.
  let prior: Stripe.Refund[] = []
  try {
    const listed = await getStripe().refunds.list({ payment_intent: intentId, limit: 100 })
    prior = listed.data.filter(
      (r) => r.metadata?.request_key === key && r.status !== 'failed' && r.status !== 'canceled'
    )
  } catch (err) {
    void logError('refunds', err, { step: 'list_prior', intent: intentId })
    return NextResponse.json(
      { error: 'stripe_failed', message: 'Could not reach Stripe. Nothing was refunded.' },
      { status: 502 }
    )
  }

  const plan: { part: (typeof refundable.parts)[number]; cents: number; refundId: string | null }[] = []
  for (const a of asked) {
    const part = refundable.parts.find((p) => p.key === a.key)
    const before = prior.find((r) => r.metadata?.part_key === a.key) ?? null
    if (before) {
      if (before.amount !== a.amountCents) {
        return NextResponse.json(
          { error: 'changed', message: 'That refund was already sent with a different amount. Close this and open it again.' },
          { status: 409 }
        )
      }
      // A tip refunded in full is already off the book: nothing left to do.
      if (part) plan.push({ part, cents: a.amountCents, refundId: before.id })
      continue
    }
    if (!part || a.amountCents > part.refundableCents) {
      return NextResponse.json(
        {
          error: 'over_refundable',
          message: part
            ? `${part.label}: at most ${formatMoney(part.refundableCents)} can go back.`
            : 'That payment has changed. Close this and open it again.',
        },
        { status: 409 }
      )
    }
    plan.push({ part, cents: a.amountCents, refundId: null })
  }
  const stillToSend = plan.reduce((sum, p) => sum + (p.refundId ? 0 : p.cents), 0)
  if (stillToSend > refundable.remainingCents) {
    return NextResponse.json(
      {
        error: 'over_refundable',
        message: `Stripe has ${formatMoney(refundable.remainingCents)} left to refund on that payment.`,
      },
      { status: 409 }
    )
  }

  const ledgerNote = `Refunded in the app by ${name}: ${note}`
  const done: { label: string; cents: number }[] = []
  const warnings: string[] = []

  for (const { part, cents, refundId: sentBefore } of plan) {
    let refundId: string
    if (sentBefore) {
      refundId = sentBefore
    } else try {
      const refund = await getStripe().refunds.create(
        {
          payment_intent: intentId,
          amount: cents,
          reason,
          metadata: { part: part.kind, part_key: part.key, request_key: key, issued_by: userId, note },
        },
        { idempotencyKey: `refund:${key}:${part.key}` }
      )
      if (refund.status === 'failed' || refund.status === 'canceled') {
        throw new Error(`refund ${refund.id} came back ${refund.status}`)
      }
      refundId = refund.id
    } catch (err) {
      void logError('refunds', err, { step: 'stripe_refund', intent: intentId, part: part.key, cents })
      const sofar =
        done.length > 0
          ? ` Already refunded: ${done.map((d) => `${d.label} ${formatMoney(d.cents)}`).join(', ')}.`
          : ' Nothing was refunded.'
      return NextResponse.json(
        { error: 'stripe_failed', message: `Stripe did not refund ${part.label}.${sofar}`, done },
        { status: 502 }
      )
    }
    done.push({ label: part.label, cents })

    if (part.kind === 'tip') {
      // Off the tips book. Marked with the refund id, so the same refund
      // replayed (a retry with the same key) is not taken off twice.
      const { data: tipRows } = await admin
        .from('tips')
        .select('id, amount_cents, note')
        .eq('stripe_payment_intent_id', intentId)
        .order('id')
      const rows = tipRows ?? []
      if (!rows.some((t) => (t.note ?? '').includes(refundId))) {
        let left = cents
        for (const t of rows) {
          if (left <= 0) break
          const take = Math.min(left, t.amount_cents)
          left -= take
          const { error } =
            take >= t.amount_cents
              ? await admin.from('tips').delete().eq('id', t.id)
              : await admin
                  .from('tips')
                  .update({
                    amount_cents: t.amount_cents - take,
                    note: `${t.note ? `${t.note} ` : ''}${formatMoney(take)} refunded (${refundId}).`,
                  })
                  .eq('id', t.id)
          if (error) {
            void logError('refunds', error.message, { step: 'tip_book', tip_id: t.id })
            warnings.push('The tip was refunded but the Tips screen did not update. Correct it there.')
          }
        }
      }
      continue
    }

    // The ledger row the webhook would write, with who and why. Keyed on the
    // refund id: whichever of the two gets there first, there is one row.
    const { error: ledgerError } = await admin.from('payments').insert({
      amount_cents: -cents,
      method: 'card',
      kind: 'refund',
      order_id: part.orderId,
      appointment_id: part.appointmentId,
      client_id: part.clientId,
      stripe_payment_intent_id: intentId,
      stripe_charge_id: refundable.chargeId,
      stripe_refund_id: refundId,
      status: 'refunded',
      processed_by: userId,
      note: ledgerNote,
    })
    if (ledgerError?.code === '23505') {
      // The webhook got there first and had to guess what the refund was
      // for. This request knows: put it on the right order or visit.
      await admin
        .from('payments')
        .update({
          order_id: part.orderId,
          appointment_id: part.appointmentId,
          client_id: part.clientId,
          processed_by: userId,
          note: ledgerNote,
        })
        .eq('stripe_refund_id', refundId)
    } else if (ledgerError) {
      // The money went back; Stripe's webhook will write the row.
      void logError('refunds', ledgerError.message, { step: 'ledger', refund: refundId })
    }

    // An order refunded in full is a refunded order: out of revenue, and its
    // products can go back on the shelf. Only the request that moves it does
    // the restock, so a retry cannot put the bottles back twice.
    // "In full" is read back from the ledger, across every way the order was
    // paid, so a card refund on an order partly paid another way does not
    // count, and a replayed request cannot count its own refund twice.
    let refundedInFull = false
    if (part.kind === 'order' && part.orderId !== null) {
      const { data: orderRows } = await admin
        .from('payments')
        .select('amount_cents, kind, status')
        .eq('order_id', part.orderId)
      const paidIn = (orderRows ?? [])
        .filter((r) => r.kind !== 'refund' && r.status === 'succeeded')
        .reduce((sum, r) => sum + r.amount_cents, 0)
      const wentBack = -(orderRows ?? [])
        .filter((r) => r.kind === 'refund')
        .reduce((sum, r) => sum + r.amount_cents, 0)
      refundedInFull = paidIn > 0 && wentBack >= paidIn
    }
    if (part.kind === 'order' && part.orderId !== null && refundedInFull) {
      const { data: moved, error: moveError } = await admin
        .from('orders')
        .update({ status: 'refunded' })
        .eq('id', part.orderId)
        .in('status', [...SOLD_ORDER_STATUSES] as never)
        .select('id, order_number')
      if (moveError) void logError('refunds', moveError.message, { step: 'order_status', order_id: part.orderId })
      if (restock && moved && moved.length > 0) {
        const { data: items } = await admin
          .from('order_items')
          .select('product_id, qty')
          .eq('order_id', part.orderId)
          .not('product_id', 'is', null)
        for (const item of items ?? []) {
          if (item.product_id === null) continue
          // As the manager, so the stock history says who put it back.
          const { error: stockError } = await supabase.rpc('adjust_stock', {
            p_product_id: item.product_id,
            p_change: item.qty,
            p_reason: 'returned',
            p_note: `Refund of order ${moved[0].order_number ?? part.orderId}`,
          })
          if (stockError) {
            void logError('refunds', stockError.message, { step: 'restock', order_id: part.orderId })
            warnings.push('The refund went through but some stock did not go back on the shelf. Adjust it in Inventory.')
            break
          }
        }
      }
    }
  }

  return NextResponse.json({
    ok: true,
    refunded_cents: total,
    done,
    ...(warnings.length > 0 ? { warning: [...new Set(warnings)].join(' ') } : {}),
  })
}
