import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'
import type {
  CustomerOption,
  SellableProduct,
  SellablePackage,
  SellableService,
} from '@/components/shared/PointOfSale'
import type { CardPaymentToRecord } from '@/components/shared/CardPaymentsToRecord'
import { studioTimeZone } from '@/lib/csv/export'

/** Fresno County's combined rate, unless the studio has set its own. */
const DEFAULT_TAX_RATE = 0.0835

export interface TillData {
  products: SellableProduct[]
  customers: CustomerOption[]
  taxRate: number
  packages: SellablePackage[]
  services: SellableService[]
  toRecord: CardPaymentToRecord[]
  /** Current staff, for who a tip is for. */
  staff: { id: string; name: string }[]
  timeZone: string
}

/**
 * Everything the till needs, read once. The Sales page and the Sell panel on a
 * client's record both call this, so the two tills can never price or list
 * things differently.
 */
export async function loadTillData(supabase: SupabaseClient<Database>): Promise<TillData> {
  const [
    { data: products },
    { data: clients },
    { data: rateSetting },
    { data: packages },
    { data: services },
    { data: toRecord },
    timeZone,
    { data: staffRows },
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
      // Every one still open, however old: the same list Orders shows. The
      // panel folds all but the newest few away.
      .order('paid_at', { ascending: false })
      .limit(50),
    // The studio's zone (the first location's), for the times shown.
    studioTimeZone(supabase),
    // Who a tip can be for (100).
    supabase
      .from('profiles')
      .select('id, first_name, last_name, email')
      .neq('role', 'client')
      .is('suspended_at', null)
      .order('first_name'),
  ])

  const parsedRate = Number(rateSetting?.text_value)
  const taxRate =
    Number.isFinite(parsedRate) && parsedRate >= 0 && parsedRate < 1 ? parsedRate : DEFAULT_TAX_RATE

  return {
    products: (products ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      sku: p.sku,
      barcode: p.barcode,
      price_cents: p.price_cents,
      stock_qty: Number(p.stock_qty),
      unit: p.unit,
      external_url: p.external_url,
      image_url: p.image_url,
      brand: (p.brands as { name: string } | null)?.name ?? null,
      category_id: p.category_id,
    })),
    customers: (clients ?? []).map((c) => ({
      id: c.id,
      name: `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim() || (c.email ?? 'Client'),
      email: c.email,
    })),
    taxRate,
    packages: (packages ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      service_name: (p.services as { name: string } | null)?.name ?? null,
      session_count: p.session_count,
      price_cents: p.price_cents,
      valid_days: p.valid_days,
    })),
    // Menu order: category by category, each in its own order (093).
    services: (services ?? [])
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
          .map((x) => x.row),
    staff: (staffRows ?? []).map((m) => ({
      id: m.id,
      name: `${m.first_name ?? ''} ${m.last_name ?? ''}`.trim() || (m.email ?? 'Staff'),
    })),
    toRecord: (toRecord ?? []).map(
      (u): CardPaymentToRecord => ({
        id: u.id,
        amount_cents: u.amount_cents,
        paid_at: u.paid_at,
        description: u.description,
      })
    ),
    timeZone,
  }
}
