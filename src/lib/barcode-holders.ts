import { createClient } from '@/lib/supabase/client'
import { barcodeVariants, shelfLabel, shelfSide } from '@/types/barcode'

export interface BarcodeHolder {
  id: number
  name: string
  is_retail: boolean
  is_active: boolean
  archived_at: string | null
}

/**
 * Every product (archived ones too) that carries `code` in any zero-padded
 * form, apart from `excludeId`. The unique index only sees the exact string,
 * so the app asks with every rendering of the GTIN before it writes.
 *
 * Null when the lookup itself failed.
 */
export async function findBarcodeHolders(
  code: string,
  excludeId: number | null
): Promise<BarcodeHolder[] | null> {
  let query = createClient()
    .from('products')
    .select('id, name, is_retail, is_active, archived_at')
    .in('barcode', barcodeVariants(code))
    .limit(10)
  if (excludeId !== null) query = query.neq('id', excludeId)
  const { data, error } = await query
  if (error) return null
  return data ?? []
}

/** The sentence for a same-side clash (097): names the product and the rule. */
export function sameSideBarcodeMessage(holder: BarcodeHolder): string {
  const archived = holder.archived_at || !holder.is_active ? ' (archived)' : ''
  return `${holder.name}${archived} already has that barcode on ${shelfLabel(shelfSide(holder))}. A barcode can be on one retail product and one back-bar product, not two on the same side.`
}

/**
 * A 23505 with no same-side holder to name. Before 097 is applied, the old
 * index (040) still refuses a code shared across sides; this says so plainly
 * instead of blaming a product that is not there.
 */
export const SHARED_CODE_REFUSED =
  'The database refused a second product with this barcode. Sharing one code between a retail and a back-bar product needs database update 097, which has not been applied yet.'
