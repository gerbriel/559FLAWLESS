import { NextResponse } from 'next/server'
import type Stripe from 'stripe'
import { logError } from '@/lib/log-error'
import { queueNotificationEmails } from '@/lib/notification-email'
import { checkUserRateLimit, rateLimitedResponse } from '@/lib/rate-limit'
import { getStripe, stripeConfigured } from '@/lib/stripe'
import { createAdminClient } from '@/lib/supabase/admin'
import { addMinutes } from '@/lib/time'
import {
  CARD_PAYMENTS_TO_RECORD_DAYS,
  OUR_METADATA_KINDS,
  frontDeskOnly,
  matchOrParkCardPayment,
} from '@/lib/till-ticket'

export const dynamic = 'force-dynamic'

/** Never page past this many payments in one check. */
const MAX_INTENTS = 500
/** Ids per `in` filter, to keep the query string short. */
const CHUNK = 100

/**
 * Check Stripe (094): pick up any Tap to Pay payment from the last week the
 * webhook never delivered, so nothing charged is lost because an event went
 * astray.
 *
 * This only READS Stripe, with the studio's own secret key, so a payment it
 * finds is Stripe's word that the money moved, the same as a signed event.
 * Each one the till does not already know (not on a ticket, not parked) goes
 * through matchOrParkCardPayment, the webhook's own rule: it settles the
 * oldest Stripe app sale waiting for that amount, or parks it for the Sales
 * page and tells front desk once.
 *
 * Kept to what a Tap to Pay sale looks like: succeeded, dollars, the latest
 * charge card_present, and none of our metadata kinds. Parked for what is
 * left after any refund; skipped when that is nothing.
 * Front desk and up; once a minute per person.
 */
export async function POST() {
  const gate = await frontDeskOnly()
  if (!gate.ok) return gate.response

  const limit = await checkUserRateLimit(gate.userId, 'stripeSync')
  if (!limit.allowed) return rateLimitedResponse('stripeSync')

  if (!stripeConfigured()) {
    return NextResponse.json(
      { error: 'stripe_not_configured', message: 'Stripe is not set up.' },
      { status: 503 }
    )
  }

  const since = addMinutes(new Date(), -CARD_PAYMENTS_TO_RECORD_DAYS * 24 * 60)
  const tapped: Stripe.PaymentIntent[] = []
  let seen = 0
  try {
    for await (const pi of getStripe().paymentIntents.list({
      created: { gte: Math.floor(since.getTime() / 1000) },
      limit: 100,
      expand: ['data.latest_charge'],
    })) {
      seen += 1
      if (seen > MAX_INTENTS) break
      if (isTapToPay(pi)) tapped.push(pi)
    }
  } catch (err) {
    void logError('pos/stripe-sync', err, { step: 'list' })
    return NextResponse.json(
      { error: 'stripe_failed', message: 'Could not reach Stripe. Try again in a minute.' },
      { status: 502 }
    )
  }

  const admin = createAdminClient()

  // What the till already knows: on a ticket, or parked.
  const known = new Set<string>()
  const ids = tapped.map((pi) => pi.id)
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK)
    const [{ data: onTicket, error: ticketError }, { data: parked, error: parkedError }] = await Promise.all([
      admin.from('till_tickets').select('stripe_payment_intent_id').in('stripe_payment_intent_id', chunk),
      admin
        .from('stripe_unmatched_payments')
        .select('stripe_payment_intent_id')
        .eq('kind', 'payment')
        .in('stripe_payment_intent_id', chunk),
    ])
    if (ticketError || parkedError) {
      void logError('pos/stripe-sync', ticketError?.message ?? parkedError?.message ?? 'lookup failed', {
        step: 'known',
      })
      return NextResponse.json(
        { error: 'lookup_failed', message: 'Could not read the sales on file.' },
        { status: 500 }
      )
    }
    for (const t of onTicket ?? []) if (t.stripe_payment_intent_id) known.add(t.stripe_payment_intent_id)
    for (const u of parked ?? []) known.add(u.stripe_payment_intent_id)
  }

  let parkedCount = 0
  let settledCount = 0
  // Oldest first, so ties settle the way the webhook would have settled them.
  const fresh = tapped.filter((pi) => !known.has(pi.id)).sort((a, b) => a.created - b.created)
  for (const pi of fresh) {
    const charge = pi.latest_charge as Stripe.Charge
    try {
      const result = await matchOrParkCardPayment(admin, {
        intent: pi.id,
        charge: charge.id,
        amountCents: netCents(pi),
        description: pi.description ?? null,
        paidAt: new Date(charge.created * 1000).toISOString(),
      })
      if (result.outcome === 'settled') settledCount += 1
      else if (result.outcome === 'parked' && result.isNew) parkedCount += 1
    } catch (err) {
      void logError('pos/stripe-sync', err, { step: 'match_or_park', payment_intent: pi.id })
      return NextResponse.json(
        {
          error: 'sync_failed',
          message: 'Stopped partway through. What was found so far is saved; try again in a minute.',
          found: parkedCount + settledCount,
        },
        { status: 500 }
      )
    }
  }

  if (parkedCount > 0) queueNotificationEmails()

  return NextResponse.json({
    ok: true,
    found: parkedCount + settledCount,
    parked: parkedCount,
    settled: settledCount,
    checked: Math.min(seen, MAX_INTENTS),
  })
}

/** Succeeded, in dollars, card present, something left after refunds, and not one of ours. */
function isTapToPay(pi: Stripe.PaymentIntent): boolean {
  if (pi.status !== 'succeeded' || pi.currency !== 'usd') return false
  if (pi.metadata?.kind && OUR_METADATA_KINDS.has(pi.metadata.kind)) return false
  const charge = pi.latest_charge
  if (!charge || typeof charge === 'string') return false
  if (charge.payment_method_details?.type !== 'card_present') return false
  return netCents(pi) > 0
}

/** What the studio still holds of it: received less anything refunded since. */
function netCents(pi: Stripe.PaymentIntent): number {
  const charge = pi.latest_charge
  const refunded = charge && typeof charge !== 'string' ? (charge.amount_refunded ?? 0) : 0
  return pi.amount_received - refunded
}
