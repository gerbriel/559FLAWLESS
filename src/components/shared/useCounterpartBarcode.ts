'use client'

import * as React from 'react'
import { createClient } from '@/lib/supabase/client'
import { baseProductName, findCounterpartWithBarcode } from '@/types/barcode'

export interface CounterpartBarcode {
  id: number
  name: string
  barcode: string
}

/** `%` and `_` are wildcards to ilike, and `\` escapes them. */
function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`)
}

/**
 * The same bottle on the other side of the shelf, when it already has a
 * barcode this product could reuse (097 lets a retail row and its back-bar
 * twin share one).
 *
 * "Same bottle" is the name with a trailing "(back bar)" dropped, compared
 * without case. Only looked up while `enabled` (the field is open and empty),
 * and debounced, since the new-product form calls this as the name is typed.
 */
export function useCounterpartBarcode({
  productId,
  name,
  isRetail,
  enabled,
}: {
  /** Null for a product that does not exist yet. */
  productId: number | null
  name: string
  isRetail: boolean | undefined
  enabled: boolean
}): CounterpartBarcode | null {
  const [found, setFound] = React.useState<{ key: string; hit: CounterpartBarcode | null } | null>(
    null
  )
  const base = baseProductName(name)
  const key = `${productId ?? 'new'}|${base}|${isRetail === undefined ? '' : String(isRetail)}`
  const active = enabled && base.length >= 2 && isRetail !== undefined

  React.useEffect(() => {
    if (!active || isRetail === undefined) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      void (async () => {
        const { data } = await createClient()
          .from('products')
          .select('id, name, barcode, is_retail')
          .eq('is_retail', !isRetail)
          .not('barcode', 'is', null)
          .is('archived_at', null)
          .ilike('name', `${likeLiteral(base)}%`)
          .limit(10)
        if (cancelled) return
        const hit = findCounterpartWithBarcode(
          { id: productId ?? -1, name, is_retail: isRetail, barcode: null },
          data ?? []
        )
        setFound({ key, hit: hit && hit.barcode ? { id: hit.id, name: hit.name, barcode: hit.barcode } : null })
      })()
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [active, base, isRetail, key, name, productId])

  return active && found?.key === key ? found.hit : null
}
