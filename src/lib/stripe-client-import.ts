import 'server-only'
import type Stripe from 'stripe'
import type { createAdminClient } from '@/lib/supabase/admin'

type Admin = ReturnType<typeof createAdminClient>

/** Placeholder first name when Stripe has no name and no usable email. */
export const STRIPE_PLACEHOLDER_NAME = 'Stripe customer'
const STUB_NOTE = 'Added in Stripe'

export type StripeImportResult =
  /** A client account with the same email took this customer id. */
  | { action: 'linked'; profileId: string }
  /** A new Not signed up contact, source 'stripe'. */
  | { action: 'added'; stubId: number }
  /** An existing contact gained the customer id, or a detail it was missing. */
  | { action: 'updated'; stubId: number }
  /** Already known here, and nothing to fill in. */
  | { action: 'unchanged'; profileId?: string; stubId?: number }
  | { action: 'skipped'; reason: SkipReason }

export type SkipReason =
  | 'deleted'
  /** Made by us (src/lib/stripe-customer.ts): it already belongs to an account. */
  | 'ours'
  /** No name, no email, no phone: nothing a person could recognise. */
  | 'no_details'
  /** The email belongs to a staff account. Never attached to staff. */
  | 'staff_email'
  /** The matching client already has a different Stripe customer. */
  | 'has_other_customer'
  /** Ambiguous or refused by the database's duplicate rules; left for a person. */
  | 'conflict'

/**
 * Bring one Stripe customer the studio made in the Stripe dashboard or app
 * into the client list (094).
 *
 * Match order, first hit wins:
 *   a. a profile (or a membership, 083) already holding this customer id: done
 *   b. a client profile with exactly this email, no customer of its own, not
 *      merged away: it takes the id (compare-and-set on a null column)
 *   c. a contact (client_stubs) already holding the id: fill name, phone or
 *      email only where the contact has none
 *   d. an unclaimed contact with exactly this email: it takes the id when it
 *      has none, and fills empty fields the same way
 *   e. otherwise a new contact, source 'stripe'
 *
 * Never overwrites anything staff typed. Never attaches to a staff account.
 * The service role is required: both id columns are guarded (091/092, 094).
 *
 * A database refusal that is about the data (a duplicate, a check) is a
 * 'skipped' result, never a throw. A race with a concurrent webhook or import
 * (23505 on the customer id or the unclaimed-email index) is retried once from
 * the top, where it then lands in (c) or (d). Throws only when the database
 * itself fails a read or an unexpected write.
 */
export async function importStripeCustomer(
  admin: Admin,
  customer: Stripe.Customer | Stripe.DeletedCustomer
): Promise<StripeImportResult> {
  if ('deleted' in customer && customer.deleted) return { action: 'skipped', reason: 'deleted' }
  const c = customer as Stripe.Customer
  if (c.metadata?.client_id) return { action: 'skipped', reason: 'ours' }

  const details = normalise(c)
  if (!details.name && !details.email && !details.phone) {
    return { action: 'skipped', reason: 'no_details' }
  }

  const first = await attempt(admin, c.id, details)
  if (first !== 'retry') return first
  const second = await attempt(admin, c.id, details)
  return second === 'retry' ? { action: 'skipped', reason: 'conflict' } : second
}

interface Details {
  email: string | null
  phone: string | null
  name: string | null
  firstName: string | null
  lastName: string | null
}

/** Lowercased, trimmed email (null unless it looks like one); trimmed name and phone. */
export function normalise(c: Pick<Stripe.Customer, 'email' | 'name' | 'phone'>): Details {
  const rawEmail = c.email?.trim().toLowerCase() ?? ''
  const email = /^[^\s@]+@[^\s@]+$/.test(rawEmail) && rawEmail.length <= 254 ? rawEmail : null
  const phone = c.phone?.trim().slice(0, 40) || null
  const name = c.name?.trim().replace(/\s+/g, ' ') || null
  let firstName: string | null = null
  let lastName: string | null = null
  if (name) {
    const space = name.indexOf(' ')
    firstName = (space === -1 ? name : name.slice(0, space)).slice(0, 120)
    lastName = space === -1 ? null : name.slice(space + 1).slice(0, 120) || null
  }
  return { email, phone, name, firstName, lastName }
}

/** What a new contact is called when Stripe has no name. */
export function fallbackFirstName(email: string | null): string {
  const local = email?.split('@')[0]?.trim()
  return local ? local.slice(0, 120) : STRIPE_PLACEHOLDER_NAME
}

/** ilike with no wildcards: the email is matched exactly, case-insensitively. */
function exactIlike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

function sameEmail(a: string | null | undefined, b: string): boolean {
  return (a ?? '').trim().toLowerCase() === b
}

async function attempt(
  admin: Admin,
  customerId: string,
  d: Details
): Promise<StripeImportResult | 'retry'> {
  // ── a. Already on an account ───────────────────────────────
  const [{ data: holder, error: holderError }, { data: member, error: memberError }] = await Promise.all([
    admin.from('profiles').select('id').eq('stripe_customer_id', customerId).limit(1),
    admin.from('client_memberships').select('client_id').eq('stripe_customer_id', customerId).limit(1),
  ])
  if (holderError) throw new Error(`read profile by customer: ${holderError.message}`)
  if (memberError) throw new Error(`read membership by customer: ${memberError.message}`)
  if (holder && holder.length > 0) return { action: 'unchanged', profileId: holder[0].id }
  if (member && member.length > 0) return { action: 'unchanged', profileId: member[0].client_id }

  // ── b. A client account with this email ────────────────────
  if (d.email) {
    const { data: rows, error } = await admin
      .from('profiles')
      .select('id, role, email, stripe_customer_id, merged_into')
      .ilike('email', exactIlike(d.email))
      .limit(5)
    if (error) throw new Error(`read profile by email: ${error.message}`)
    const matches = (rows ?? []).filter((p) => sameEmail(p.email, d.email!))
    if (matches.length > 0) {
      if (matches.some((p) => p.role !== 'client')) return { action: 'skipped', reason: 'staff_email' }
      const live = matches.filter((p) => !p.merged_into)
      if (live.length !== 1) return { action: 'skipped', reason: 'conflict' }
      const person = live[0]
      if (person.stripe_customer_id) return { action: 'skipped', reason: 'has_other_customer' }

      const { data: written, error: writeError } = await admin
        .from('profiles')
        .update({ stripe_customer_id: customerId })
        .eq('id', person.id)
        .eq('role', 'client')
        .is('stripe_customer_id', null)
        .select('id')
      if (writeError) {
        if (writeError.code === '23505') return 'retry'
        throw new Error(`link profile: ${writeError.message}`)
      }
      // Lost a race: the profile took a customer a moment ago. Re-read.
      if (!written || written.length === 0) return 'retry'

      // A contact made from this same customer before the person signed up on
      // their own is them: mark it claimed rather than leave a duplicate on
      // the Not signed up list. Best effort.
      await admin
        .from('client_stubs')
        .update({ claimed_by: person.id, claimed_at: new Date().toISOString() })
        .eq('stripe_customer_id', customerId)
        .is('claimed_by', null)

      return { action: 'linked', profileId: person.id }
    }
  }

  // ── c. A contact already holding this customer ─────────────
  const { data: held, error: heldError } = await admin
    .from('client_stubs')
    .select('id, first_name, last_name, email, phone, claimed_by')
    .eq('stripe_customer_id', customerId)
    .limit(1)
  if (heldError) throw new Error(`read stub by customer: ${heldError.message}`)
  if (held && held.length > 0) {
    const stub = held[0]
    if (stub.claimed_by) return { action: 'unchanged', stubId: stub.id }
    return fillGaps(admin, stub, d, {})
  }

  // ── d. An unclaimed contact with this email ────────────────
  if (d.email) {
    const { data: rows, error } = await admin
      .from('client_stubs')
      .select('id, first_name, last_name, email, phone, claimed_by, stripe_customer_id')
      .is('claimed_by', null)
      .ilike('email', exactIlike(d.email))
      .limit(5)
    if (error) throw new Error(`read stub by email: ${error.message}`)
    const matches = (rows ?? []).filter((s) => sameEmail(s.email, d.email!))
    if (matches.length > 1) return { action: 'skipped', reason: 'conflict' }
    if (matches.length === 1) {
      const stub = matches[0]
      // Another Stripe customer already on this contact: a duplicate at Stripe.
      if (stub.stripe_customer_id) return { action: 'skipped', reason: 'has_other_customer' }
      return fillGaps(admin, stub, d, { stripe_customer_id: customerId })
    }
  }

  // ── e. Someone new ─────────────────────────────────────────
  const { data: inserted, error: insertError } = await admin
    .from('client_stubs')
    .insert({
      first_name: d.firstName ?? fallbackFirstName(d.email),
      last_name: d.lastName,
      email: d.email,
      phone: d.phone,
      source: 'stripe',
      note: STUB_NOTE,
      stripe_customer_id: customerId,
    })
    .select('id')
    .single()
  if (insertError) {
    // A concurrent webhook or import made it, or the email or phone belongs to
    // somebody already here (051's duplicate rule). The retry tells them apart.
    if (insertError.code === '23505') return 'retry'
    if (insertError.code === '23514') return { action: 'skipped', reason: 'conflict' }
    throw new Error(`add stub: ${insertError.message}`)
  }
  return { action: 'added', stubId: inserted.id }
}

interface StubRow {
  id: number
  first_name: string
  last_name: string | null
  email: string | null
  phone: string | null
}

/**
 * Fill what the contact is missing, never what it has. The first name counts
 * as missing only when it is the placeholder this importer wrote itself.
 */
async function fillGaps(
  admin: Admin,
  stub: StubRow,
  d: Details,
  extra: { stripe_customer_id?: string }
): Promise<StripeImportResult | 'retry'> {
  const names: { first_name?: string; last_name?: string } = {}
  const placeholder =
    stub.first_name === STRIPE_PLACEHOLDER_NAME ||
    (!stub.last_name && stub.first_name === fallbackFirstName(stub.email) && !!stub.email)
  if (d.firstName && placeholder) names.first_name = d.firstName
  if (d.lastName && !stub.last_name?.trim()) names.last_name = d.lastName

  const contact: { email?: string; phone?: string } = {}
  if (d.email && !stub.email?.trim()) contact.email = d.email
  if (d.phone && !stub.phone?.trim()) contact.phone = d.phone

  const patch = { ...extra, ...names, ...contact }
  if (Object.keys(patch).length === 0) return { action: 'unchanged', stubId: stub.id }

  let query = admin.from('client_stubs').update(patch).eq('id', stub.id).is('claimed_by', null)
  if (extra.stripe_customer_id) query = query.is('stripe_customer_id', null)
  const { data: written, error } = await query.select('id')
  if (error) {
    if (error.code === '23514') return { action: 'skipped', reason: 'conflict' }
    if (error.code !== '23505') throw new Error(`update stub: ${error.message}`)

    // Either the email or phone belongs to somebody else (051's duplicate
    // rule) or the customer id raced in elsewhere. Try again without the
    // contact details; a second refusal is the race, and starts over.
    const reduced = { ...extra, ...names }
    if (Object.keys(contact).length === 0) return 'retry'
    if (Object.keys(reduced).length === 0) return { action: 'unchanged', stubId: stub.id }
    let again = admin.from('client_stubs').update(reduced).eq('id', stub.id).is('claimed_by', null)
    if (extra.stripe_customer_id) again = again.is('stripe_customer_id', null)
    const { data: rewritten, error: againError } = await again.select('id')
    if (againError) {
      if (againError.code === '23505') return 'retry'
      throw new Error(`update stub: ${againError.message}`)
    }
    if (!rewritten || rewritten.length === 0) return 'retry'
    return { action: 'updated', stubId: stub.id }
  }
  // Claimed, or given a customer, between the read and the write.
  if (!written || written.length === 0) return 'retry'
  return { action: 'updated', stubId: stub.id }
}

/** Running totals for a bulk import. */
export interface StripeImportCounts {
  linked: number
  added: number
  updated: number
  unchanged: number
  skipped: number
}

export function emptyCounts(): StripeImportCounts {
  return { linked: 0, added: 0, updated: 0, unchanged: 0, skipped: 0 }
}

export function tally(counts: StripeImportCounts, result: StripeImportResult): void {
  counts[result.action] += 1
}
