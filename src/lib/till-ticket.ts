/**
 * The staff side of a till ticket (090): who may touch one, and what the
 * till is shown while it waits.
 *
 * A ticket is a till sale waiting for a card payment taken through Stripe,
 * either a phone link (Checkout) or Tap to Pay in the Stripe app. The webhook
 * is what settles it; these helpers only read it and let staff act on it.
 */

import 'server-only'
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import type { createAdminClient } from '@/lib/supabase/admin'
import { studioTimeZone } from '@/lib/csv/export'
import { logError } from '@/lib/log-error'
import {
  addMinutes,
  dateKeyInTimeZone,
  endOfDayInTimeZone,
  formatDateInTimeZone,
  formatTimeInTimeZone,
} from '@/lib/time'
import { formatMoney } from '@/lib/utils'
import { isFrontDesk, type UnmatchedReason } from '@/types/database'

type Admin = ReturnType<typeof createAdminClient>

/**
 * How far back a till ticket and a card payment count as candidates for each
 * other. A Stripe app ticket waits until the end of the studio day (094), so
 * a day covers every ticket still open.
 */
export const CARD_MATCH_WINDOW_MINUTES = 24 * 60

/**
 * Ringing up a Stripe app sale looks this far back for a card payment of the
 * same amount nobody has recorded yet: the card is usually charged first and
 * the sale written in later, minutes or hours after.
 */
export const RECORD_LATER_WINDOW_MINUTES = 12 * 60

/**
 * Which tickets a payment may settle on its own (webhook, Check Stripe): one
 * rung up at most this long BEFORE the charge. The charge-after-ring-up case
 * only; a card charged first is recorded from the Sales page, by a person.
 * Also why an abandoned morning ticket, still open until midnight, can never
 * take an afternoon tap of the same amount.
 */
export const TICKET_BEFORE_CHARGE_MINUTES = 120
/** Clock slack the other way: a ticket rung up just after the tap still counts. */
export const TICKET_AFTER_CHARGE_MINUTES = 2

/** The parked reasons that mean "no sale has this money yet". */
export const RECORDABLE_REASONS: UnmatchedReason[] = ['no_ticket', 'several_tickets']

/** How far back the Sales page lists card payments still to record. */
export const CARD_PAYMENTS_TO_RECORD_DAYS = 7

/** A phone link ticket's life (Stripe closes its Checkout session then). */
export const PHONE_LINK_TICKET_MINUTES = 30

/**
 * How long past its time a Stripe app ticket is kept awaiting before the
 * ticket route lets it go. A Tap to Pay charge made just before the end is
 * still on its way as a webhook; letting the ticket go the moment the clock
 * runs out would cancel a sale whose money is landing.
 */
export const STRIPE_APP_GRACE_MINUTES = 5

type Gate =
  | { ok: true; supabase: Awaited<ReturnType<typeof createClient>>; userId: string }
  | { ok: false; response: NextResponse }

/** Signed in, not suspended, front desk or above. */
export async function frontDeskOnly(): Promise<Gate> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) {
    return { ok: false, response: NextResponse.json({ error: 'unauthorized' }, { status: 401 }) }
  }
  const { data: me } = await supabase
    .from('profiles')
    .select('role, suspended_at')
    .eq('id', user.id)
    .maybeSingle()
  if (!me || me.suspended_at || !isFrontDesk(me.role)) {
    return { ok: false, response: NextResponse.json({ error: 'forbidden' }, { status: 403 }) }
  }
  return { ok: true, supabase, userId: user.id }
}

/** The ticket id from the path, or null when it is not one. */
export function ticketIdFrom(raw: string): number | null {
  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

/**
 * When a new ticket stops waiting. A phone link lives as long as its Checkout
 * session. A Stripe app ticket waits until the end of the studio day: staff
 * often charge the card first and ring the sale up later, or ring it up and
 * charge it later, and a sale that lapsed at minute 30 would park the money
 * instead of settling it. Never less than the phone link's half hour, so a
 * sale rung up at 11:50 PM still has time to be charged.
 */
export async function ticketExpiresAt(
  admin: Admin,
  method: 'phone_link' | 'stripe_app',
  now: Date
): Promise<Date> {
  const minimum = addMinutes(now, PHONE_LINK_TICKET_MINUTES)
  if (method === 'phone_link') return minimum
  const endOfDay = endOfDayInTimeZone(now, await studioTimeZone(admin))
  return endOfDay.getTime() > minimum.getTime() ? endOfDay : minimum
}

/**
 * Every `metadata.kind` this codebase puts on a Stripe object. A
 * payment_intent.succeeded carrying one of these is ours and is settled by
 * its checkout event, never matched by amount.
 */
export const OUR_METADATA_KINDS: ReadonlySet<string> = new Set([
  'till_ticket',
  'product_order',
  'appointment_deposit',
  'appointment_balance',
  'membership',
])

/** Why a payment was parked, from the state of the ticket it was likely for. */
export function reasonFor(status: string | null): UnmatchedReason {
  switch (status) {
    case 'cancelled':
      return 'ticket_cancelled'
    case 'expired':
      return 'ticket_expired'
    case 'paid':
      return 'ticket_paid'
    default:
      return 'no_ticket'
  }
}

/** A card payment Stripe says succeeded, as the matcher needs it. */
export interface CardPayment {
  intent: string
  charge: string | null
  amountCents: number
  description: string | null
  /** ISO instant the charge was made. */
  paidAt: string
}

/** Throw on a failed write, so the caller's 500 (and Stripe's retry) follows. */
function must<T extends { error: { message: string } | null }>(res: T, what: string): T {
  if (res.error) throw new Error(`${what}: ${res.error.message}`)
  return res
}

/**
 * Park a card payment no till ticket could take (090), for staff to record on
 * the Sales page, match on Orders, or for a manager to dismiss. Upserted on
 * the intent id and never overwritten, so a retried event, or the webhook and
 * Check Stripe racing each other, leaves one row (and any match made since)
 * as it is.
 *
 * Only the call that actually wrote the row tells front desk, so each intent
 * rings the bell once. Returns whether this call parked it.
 */
export async function parkCardPayment(
  admin: Admin,
  p: CardPayment & { reason: UnmatchedReason }
): Promise<boolean> {
  // A duplicate delivery may land after the first one settled a ticket with
  // this intent; then there is nothing to park.
  const { data: settled } = must(
    await admin.from('till_tickets').select('id').eq('stripe_payment_intent_id', p.intent).limit(1),
    `re-check till ticket for ${p.intent}`
  )
  if (settled && settled.length > 0) return false
  const { data: inserted } = must(
    await admin
      .from('stripe_unmatched_payments')
      .upsert(
        {
          stripe_payment_intent_id: p.intent,
          kind: 'payment',
          stripe_charge_id: p.charge,
          amount_cents: p.amountCents,
          description: p.description,
          paid_at: p.paidAt,
          reason: p.reason,
        },
        { onConflict: 'stripe_payment_intent_id,kind', ignoreDuplicates: true }
      )
      .select('id'),
    `park card payment ${p.intent}`
  )
  if (!inserted || inserted.length === 0) return false
  await notifyCardPaymentToRecord(admin, p)
  return true
}

/**
 * Tell front desk and up that money came in that no sale accounts for yet.
 * Best effort: the parked row is the record and the Sales page lists it; a
 * bell that fails to ring must not undo it or make Stripe retry.
 */
async function notifyCardPaymentToRecord(admin: Admin, p: CardPayment): Promise<void> {
  try {
    const { data: staff, error } = await admin
      .from('profiles')
      .select('id')
      .in('role', ['front_desk', 'manager', 'admin'])
      .is('suspended_at', null)
    if (error) throw new Error(error.message)
    if (!staff || staff.length === 0) return

    const tz = await studioTimeZone(admin)
    const paid = new Date(p.paidAt)
    const time = formatTimeInTimeZone(paid, tz)
    const when =
      dateKeyInTimeZone(paid, tz) === dateKeyInTimeZone(new Date(), tz)
        ? `at ${time}`
        : `on ${formatDateInTimeZone(paid, tz)} at ${time}`

    const { error: insertError } = await admin.from('notifications').insert(
      staff.map((s) => ({
        user_id: s.id,
        type: 'system' as const,
        title: 'Card payment to record',
        body: `${formatMoney(p.amountCents)} charged in the Stripe app ${when}. Record what it was for.`,
        link: '/dashboard/sell',
      }))
    )
    if (insertError) throw new Error(insertError.message)
  } catch (err) {
    void logError('till-ticket', err, { step: 'notify_card_payment', payment_intent: p.intent })
  }
}

/**
 * Tell the person who rang a sale up that its card payment has landed.
 *
 * The till's own waiting screen already turns into the receipt within a few
 * seconds, but only for someone still looking at it. Whoever walked off to the
 * treatment room, or rang it on another device, hears it from the bell (and
 * its email). One notice, to the staff member on the ticket; a sale rung by
 * the service role has nobody to tell. Best effort: a failed notice never
 * undoes a settled payment or makes Stripe retry.
 */
export async function notifyTicketPaid(admin: Admin, ticketId: number): Promise<void> {
  try {
    const { data: t } = await admin
      .from('till_tickets')
      .select('id, amount_cents, method, created_by, guest_name, profiles!till_tickets_client_id_fkey(first_name, last_name)')
      .eq('id', ticketId)
      .maybeSingle()
    if (!t || !t.created_by) return
    const client = t.profiles as { first_name: string | null; last_name: string | null } | null
    const who =
      (client ? `${client.first_name ?? ''} ${client.last_name ?? ''}`.trim() : '') || t.guest_name || 'A walk-in'
    const how = t.method === 'phone_link' ? 'on their phone' : 'by card in the Stripe app'
    const { error } = await admin.from('notifications').insert({
      user_id: t.created_by,
      type: 'order' as const,
      title: `Paid: ${formatMoney(t.amount_cents)}`,
      body: `${who} paid ${how}. The sale is complete.`,
      link: '/dashboard/orders',
    })
    if (error) throw new Error(error.message)
  } catch (err) {
    void logError('till-ticket', err, { step: 'notify_ticket_paid', ticket_id: ticketId })
  }
}

export type MatchOutcome =
  | { outcome: 'settled'; ticketId: number }
  | { outcome: 'parked'; isNew: boolean; reason: UnmatchedReason }
  /** Already on a ticket or already parked: nothing done. */
  | { outcome: 'known' }

/**
 * A Tap to Pay payment that is not one of ours: settle the Stripe app ticket
 * waiting for it, or park it (090). The webhook and Check Stripe both call
 * this, so a payment the webhook missed lands exactly where the webhook would
 * have put it.
 *
 * The matching rule: awaiting, Stripe app, the same amount to the cent,
 * still inside its time (or the grace after it), and rung up between two
 * hours before the charge and two minutes after it. A sale rung up and then
 * charged; never a card charged first (that is recorded from the Sales page,
 * where a person says which sale it was). When several wait for the same
 * amount, the OLDEST is settled: the first sale rung up is the first one
 * charged far more often than not. Only when none waits is it parked.
 *
 * Idempotent: an intent already on a ticket or already parked is left alone.
 * Abandoned Stripe app tickets are swept first so they cannot take it.
 */
export async function matchOrParkCardPayment(admin: Admin, p: CardPayment): Promise<MatchOutcome> {
  const { data: onTicket } = must(
    await admin.from('till_tickets').select('id').eq('stripe_payment_intent_id', p.intent).limit(1),
    `check till ticket for ${p.intent}`
  )
  if (onTicket && onTicket.length > 0) return { outcome: 'known' }
  const { data: parked } = must(
    await admin
      .from('stripe_unmatched_payments')
      .select('id')
      .eq('stripe_payment_intent_id', p.intent)
      .eq('kind', 'payment')
      .limit(1),
    `check parked payment for ${p.intent}`
  )
  if (parked && parked.length > 0) return { outcome: 'known' }

  must(await admin.rpc('expire_overdue_till_tickets'), 'sweep overdue till tickets')

  const now = new Date()
  const paid = new Date(p.paidAt)
  const since = addMinutes(now, -CARD_MATCH_WINDOW_MINUTES).toISOString()
  const { data: candidates } = must(
    await admin
      .from('till_tickets')
      .select('id')
      .eq('status', 'awaiting')
      .eq('method', 'stripe_app')
      .eq('amount_cents', p.amountCents)
      .gte('created_at', addMinutes(paid, -TICKET_BEFORE_CHARGE_MINUTES).toISOString())
      .lte('created_at', addMinutes(paid, TICKET_AFTER_CHARGE_MINUTES).toISOString())
      // Still in its time, or in the grace after it: a tap just before the
      // end whose event lands just after still finds its sale.
      .gt('expires_at', addMinutes(now, -STRIPE_APP_GRACE_MINUTES).toISOString())
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(5),
    `match till ticket for ${p.intent}`
  )

  let reason: UnmatchedReason = 'no_ticket'
  if (candidates && candidates.length > 0) {
    for (const c of candidates) {
      const { data: settled } = must(
        await admin.rpc('settle_till_ticket', {
          p_ticket: c.id,
          p_payment_intent: p.intent,
          p_charge: p.charge,
          p_paid_at: p.paidAt,
        }),
        `settle till ticket ${c.id}`
      )
      if (settled) {
        await notifyTicketPaid(admin, c.id)
        return { outcome: 'settled', ticketId: c.id }
      }
    }
    // Every one was taken a moment ago by another payment of the same amount.
    const last = candidates[candidates.length - 1]
    const { data: lost } = must(
      await admin.from('till_tickets').select('status').eq('id', last.id).maybeSingle(),
      `re-read till ticket ${last.id}`
    )
    reason = candidates.length > 1 ? 'several_tickets' : reasonFor(lost?.status ?? null)
  } else {
    // Nothing awaiting: say what became of the latest sale this amount was
    // likely for. A paid one means this is a second payment.
    const { data: latest } = must(
      await admin
        .from('till_tickets')
        .select('status')
        .eq('method', 'stripe_app')
        .eq('amount_cents', p.amountCents)
        .gte('created_at', since)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
      `find recent till ticket for ${p.intent}`
    )
    reason = reasonFor(latest?.status ?? null)
  }

  const isNew = await parkCardPayment(admin, { ...p, reason })
  return { outcome: 'parked', isNew, reason }
}
