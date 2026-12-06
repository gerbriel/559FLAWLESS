import { NextResponse } from 'next/server'
import type Stripe from 'stripe'
import { logError } from '@/lib/log-error'
import { checkUserRateLimit, rateLimitedResponse } from '@/lib/rate-limit'
import { getStripe, stripeConfigured } from '@/lib/stripe'
import { emptyCounts, importStripeCustomer, tally } from '@/lib/stripe-client-import'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { isManager } from '@/types/database'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/** Never page past this many customers in one import. */
const MAX_CUSTOMERS = 2000
/** Ids per `in` filter, to keep the query string short. */
const CHUNK = 100
/** Customers imported at once. */
const CONCURRENCY = 6

/**
 * Import from Stripe (094), on the Not signed up list.
 *
 * Reads every customer in the studio's Stripe account (up to 2000) and runs
 * each through importStripeCustomer, the same rule the customer.created and
 * customer.updated webhooks use: link to the client account with the same
 * email, or add a Not signed up contact. For customers made before the
 * webhook was listening, or an event that went astray.
 *
 * Only READS Stripe. Manager and admin, not suspended; once a minute per
 * person. Returns counts only, never anybody's details.
 */
export async function POST() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const { data: me } = await supabase
    .from('profiles')
    .select('role, suspended_at')
    .eq('id', user.id)
    .maybeSingle()
  if (!me || me.suspended_at || !isManager(me.role)) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  }

  const limit = await checkUserRateLimit(user.id, 'stripeImport')
  if (!limit.allowed) return rateLimitedResponse('stripeImport')

  if (!stripeConfigured()) {
    return NextResponse.json(
      { error: 'stripe_not_configured', message: 'Stripe is not set up.' },
      { status: 503 }
    )
  }

  const customers: Stripe.Customer[] = []
  let more = false
  try {
    for await (const customer of getStripe().customers.list({ limit: 100 })) {
      if (customers.length >= MAX_CUSTOMERS) {
        more = true
        break
      }
      customers.push(customer)
    }
  } catch (err) {
    void logError('clients/stripe-import', err, { step: 'list' })
    return NextResponse.json(
      { error: 'stripe_failed', message: 'Could not reach Stripe. Try again in a minute.' },
      { status: 502 }
    )
  }

  const admin = createAdminClient()
  const counts = emptyCounts()

  // Ours (made for an account at checkout) are skipped without a query.
  const theirs = customers.filter((c) => {
    if (c.metadata?.client_id) {
      counts.skipped += 1
      return false
    }
    return true
  })

  // Customers already on an account (or a membership, 083) need no further
  // work; finding them in bulk keeps a large account inside the time limit.
  const onAccount = new Set<string>()
  const ids = theirs.map((c) => c.id)
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK)
    const [{ data: profiles, error: profileError }, { data: members, error: memberError }] = await Promise.all([
      admin.from('profiles').select('stripe_customer_id').in('stripe_customer_id', chunk),
      admin.from('client_memberships').select('stripe_customer_id').in('stripe_customer_id', chunk),
    ])
    if (profileError || memberError) {
      void logError('clients/stripe-import', profileError?.message ?? memberError?.message ?? 'lookup failed', {
        step: 'known',
      })
      return NextResponse.json(
        { error: 'lookup_failed', message: 'Could not read the clients on file.' },
        { status: 500 }
      )
    }
    for (const p of profiles ?? []) if (p.stripe_customer_id) onAccount.add(p.stripe_customer_id)
    for (const m of members ?? []) if (m.stripe_customer_id) onAccount.add(m.stripe_customer_id)
  }

  // Oldest first (roughly: a few run at once), so a contact is usually made
  // from the first customer for a person and a later duplicate at Stripe is
  // the one skipped. The import's own retry settles any two that race.
  const queue = theirs
    .filter((c) => {
      if (onAccount.has(c.id)) {
        counts.unchanged += 1
        return false
      }
      return true
    })
    .sort((a, b) => a.created - b.created)

  let failed = false
  async function worker() {
    while (!failed) {
      const customer = queue.shift()
      if (!customer) return
      try {
        tally(counts, await importStripeCustomer(admin, customer))
      } catch (err) {
        failed = true
        void logError('clients/stripe-import', err, { step: 'import', customer: customer.id })
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker))

  if (failed) {
    return NextResponse.json(
      {
        error: 'import_failed',
        message: 'Stopped partway through. What was imported so far is saved; try again in a minute.',
        ...counts,
      },
      { status: 500 }
    )
  }

  return NextResponse.json({ ok: true, checked: customers.length, more, ...counts })
}
