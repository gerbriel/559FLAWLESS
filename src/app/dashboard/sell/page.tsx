import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import {
  PointOfSale,
  type SellableProduct,
  type SellablePackage,
} from '@/components/shared/PointOfSale'
import { isManager, isFrontDesk, type UserRole } from '@/types/database'
import type { CardPaymentToRecord } from '@/components/shared/CardPaymentsToRecord'
import { addMinutes, requestNow } from '@/lib/time'
import { CARD_PAYMENTS_TO_RECORD_DAYS } from '@/lib/till-ticket'
import { studioTimeZone } from '@/lib/csv/export'

export const dynamic = 'force-dynamic'

/** Fresno County's combined rate, unless the studio has set its own. */
const DEFAULT_TAX_RATE = 0.0835

export default async function SellPage() {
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

  if (!isFrontDesk((profile?.role ?? 'provider') as UserRole)) {
    redirect('/dashboard')
  }

  const [
    { data: products },
    { data: clients },
    { data: rateSetting },
    { data: packages },
    { data: services },
    { data: toRecord },
    timeZone,
  ] = await Promise.all([
    supabase
      .from('products')
      .select('id, name, sku, barcode, price_cents, stock_qty, unit, external_url, image_url, category_id, brands(name)')
      .eq('is_active', true)
      .eq('is_retail', true)
      .is('archived_at', null)
      .order('name'),
    supabase
      .from('profiles')
      .select('id, first_name, last_name, email')
      .eq('role', 'client')
      .is('suspended_at', null)
      .order('first_name')
      .limit(500),
    supabase
      .from('site_settings')
      .select('text_value')
      .eq('key', 'sales_tax_rate')
      .eq('is_active', true)
      .maybeSingle(),
    // Prepaid courses, on the same counter behind a switch. Fetched here so
    // the till does not have to ask for them from the browser after it has
    // already painted — PointOfSale falls back to its own request only when
    // this prop is absent.
    supabase
      .from('service_packages')
      .select('id, name, description, session_count, price_cents, valid_days, services(name)')
      .eq('is_active', true)
      .order('sort_order')
      .order('name'),
    // The counter sells treatments too (services mode of the till).
    supabase
      .from('services')
      .select('id, name, price_cents, duration_minutes, service_categories(name, sort_order)')
      .eq('is_active', true)
      .eq('requires_consultation', false)
      .order('sort_order')
      .order('id'),
    // Card payments taken in the Stripe app that no sale accounts for yet
    // (090, 094): the money is in, the sale is still to be written. Readable
    // by front desk and up (RLS).
    supabase
      .from('stripe_unmatched_payments')
      .select('id, amount_cents, paid_at, description')
      .eq('kind', 'payment')
      .is('matched_ticket_id', null)
      .is('dismissed_at', null)
      .gte('paid_at', addMinutes(new Date(requestNow()), -CARD_PAYMENTS_TO_RECORD_DAYS * 24 * 60).toISOString())
      .order('paid_at', { ascending: false })
      .limit(20),
    // The studio's zone (the first location's), for the times shown.
    studioTimeZone(supabase),
  ])

  const parsedRate = Number(rateSetting?.text_value)
  const taxRate =
    Number.isFinite(parsedRate) && parsedRate >= 0 && parsedRate < 1 ? parsedRate : DEFAULT_TAX_RATE

  const sellable: SellableProduct[] = (products ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    sku: p.sku,
    // Loaded up front so the common scan never touches the network.
    barcode: p.barcode,
    price_cents: p.price_cents,
    stock_qty: Number(p.stock_qty),
    unit: p.unit,
    external_url: p.external_url,
    // The till picks by sight, not by name — see PointOfSale.
    image_url: p.image_url,
    brand: (p.brands as { name: string } | null)?.name ?? null,
    // For a member's product perk scoped to a category (086).
    category_id: p.category_id,
  }))

  const customers = (clients ?? []).map((c) => ({
    id: c.id,
    name: `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim() || (c.email ?? 'Client'),
    email: c.email,
  }))

  const sellablePackages: SellablePackage[] = (packages ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    service_name: (p.services as { name: string } | null)?.name ?? null,
    session_count: p.session_count,
    price_cents: p.price_cents,
    valid_days: p.valid_days,
  }))

  return (
    <div>
      <h1 className="display text-3xl">Sell</h1>
      <p className="mt-2 max-w-prose text-sm text-[var(--color-muted)]">
        Ring up a product at the counter. Stock comes off the shelf straight away and the
        sale lands on the client&rsquo;s history. Anything out of stock can be shipped from
        the Rhonda Allison store instead.
      </p>

      <p className="mt-3 max-w-prose text-sm text-[var(--color-muted)]">
        Prepaid courses are sold here too, under Packages —{' '}
        <Link
          href="/dashboard/packages"
          className="underline underline-offset-4 hover:text-[var(--color-foreground)]"
        >
          the catalogue and everyone&rsquo;s balances
        </Link>{' '}
        live on their own screen.
      </p>

      <PointOfSale
        products={sellable}
        customers={customers}
        taxRate={taxRate}
        packages={sellablePackages}
        // Menu order: category by category, each in its own order. 093 keeps
        // services.sort_order grouped already; the stable sort by category
        // holds the grouping for a menu nobody has reordered since.
        services={(services ?? [])
          .map((s) => {
            const cat = s.service_categories as unknown as { name: string; sort_order: number } | null
            return {
              row: {
                id: s.id,
                name: s.name,
                price_cents: s.price_cents,
                duration_minutes: s.duration_minutes,
                category: cat?.name ?? 'Other',
              },
              catOrder: cat?.sort_order ?? Number.MAX_SAFE_INTEGER,
            }
          })
          .sort((a, b) => a.catOrder - b.catOrder)
          .map((x) => x.row)}
        canDiscount={isManager((profile?.role ?? 'provider') as UserRole)}
        timeZone={timeZone}
        toRecord={(toRecord ?? []).map(
          (u): CardPaymentToRecord => ({
            id: u.id,
            amount_cents: u.amount_cents,
            paid_at: u.paid_at,
            description: u.description,
          })
        )}
      />
    </div>
  )
}
