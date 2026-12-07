'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { createClient } from '@/lib/supabase/client'
import { Button } from '@/components/ui/button'
import { barcodeVariants, matchProductsByBarcode, pickShelfMatch } from '@/types/barcode'
import { BarcodeScanHint, useBarcodeScanner } from './BarcodeScanner'
import { BarcodeCameraScanner } from './BarcodeCameraScanner'

/**
 * Scanning on the inventory page: find the bottle, open its counter.
 *
 * Counting stock is the job this is for. Someone works along a shelf with a
 * scanner in one hand, and every scan should land them on that product's
 * adjuster with the cursor already in the box — no searching, no scrolling, no
 * losing their place.
 *
 * A code that is on file but filtered out of the current view is not an error:
 * the page reopens on All with that row focused, which is what "show me this
 * one" means.
 *
 * Since 097 a code can be on a retail row and its back-bar twin. When both are
 * found, the page asks once which shelf before jumping anywhere.
 */

export interface InventoryScanRow {
  id: number
  name: string
  barcode: string | null
  sku: string | null
  stock_qty: number
  unit: string
  is_retail: boolean
}

type FoundRow = { id: number; name: string; is_retail: boolean; onScreen: boolean }

/** Wait for the row's editor to render, then put the cursor in the amount box. */
function focusAdjuster(productId: number, attempts = 20) {
  const input = document.getElementById(`change_${productId}`)
  if (input instanceof HTMLInputElement) {
    input.focus()
    input.select()
    return
  }
  if (attempts <= 0) return
  window.setTimeout(() => focusAdjuster(productId, attempts - 1), 30)
}

function jumpToRow(productId: number): boolean {
  const row = document.querySelector<HTMLElement>(`[data-product-row="${productId}"]`)
  if (!row) return false

  row.scrollIntoView({ behavior: 'smooth', block: 'center' })
  row.classList.add('bg-[var(--color-clay-soft)]')
  window.setTimeout(() => row.classList.remove('bg-[var(--color-clay-soft)]'), 2200)

  // Already open — clicking would be the close button.
  if (!document.getElementById(`change_${productId}`)) {
    row.querySelector<HTMLButtonElement>('[data-product-edit] button')?.click()
  }
  focusAdjuster(productId)
  return true
}

export function BarcodeInventoryScan({
  rows,
  focusId,
}: {
  rows: InventoryScanRow[]
  /** Set by ?focus= after a scan landed on a product the filter was hiding. */
  focusId?: number | null
}) {
  const router = useRouter()
  const [lastCode, setLastCode] = React.useState<string | null>(null)
  const [camera, setCamera] = React.useState(false)
  const [choice, setChoice] = React.useState<{ code: string; retail: FoundRow; backbar: FoundRow } | null>(
    null
  )

  const rowsRef = React.useRef(rows)
  React.useEffect(() => {
    rowsRef.current = rows
  }, [rows])

  React.useEffect(() => {
    if (focusId == null) return
    // One frame, so the table it is looking for exists.
    const id = window.setTimeout(() => jumpToRow(focusId), 0)
    return () => window.clearTimeout(id)
  }, [focusId])

  const go = React.useCallback(
    (row: FoundRow) => {
      if (row.onScreen && jumpToRow(row.id)) return
      toast.message(`${row.name} is outside this filter.`, {
        description: 'Showing all stock.',
      })
      router.push(`/dashboard/inventory?filter=all&focus=${row.id}`)
    },
    [router]
  )

  const handleCode = React.useCallback(
    async (code: string) => {
      setLastCode(code)
      setChoice(null)

      // On screen first. Under a Retail or Back bar filter only that side is
      // listed, so the filter has already said which shelf this is.
      const here = pickShelfMatch(matchProductsByBarcode(code, rowsRef.current))
      if (here.kind === 'one') {
        if (jumpToRow(here.product.id)) return
      } else if (here.kind === 'choose') {
        setChoice({
          code,
          retail: { ...here.retail, onScreen: true },
          backbar: { ...here.backbar, onScreen: true },
        })
        return
      }

      // Not on screen. It may still be on file — back bar while the Retail
      // filter is on, most likely.
      const variants = barcodeVariants(code)
      const { data } = await createClient()
        .from('products')
        .select('id, name, barcode, is_retail, is_active, archived_at')
        .in('barcode', variants)
        .limit(10)

      const all = data ?? []
      const live = all.filter((r) => !r.archived_at && r.is_active)

      if (all.length === 0) {
        toast.error(`No product carries the barcode ${code}.`, {
          description: 'Open a product and save the code against it first.',
        })
        return
      }

      if (live.length === 0) {
        toast.error(`${all[0].name} is archived.`)
        return
      }

      const onScreen = new Set(rowsRef.current.map((r) => r.id))
      const found = pickShelfMatch(live)
      if (found.kind === 'choose') {
        setChoice({
          code,
          retail: { ...found.retail, onScreen: onScreen.has(found.retail.id) },
          backbar: { ...found.backbar, onScreen: onScreen.has(found.backbar.id) },
        })
        return
      }
      if (found.kind === 'one') go({ ...found.product, onScreen: onScreen.has(found.product.id) })
    },
    [go]
  )

  useBarcodeScanner({
    enabled: !camera && choice === null,
    onScan: (scan) => {
      void handleCode(scan.code)
    },
  })

  const withBarcode = rows.filter((r) => r.barcode).length

  return (
    <>
      <BarcodeScanHint
        className="mt-8"
        label={
          withBarcode === 0
            ? 'Scan a barcode to jump to a product. None of these have one saved yet — open a row to add it.'
            : `Scan a barcode to jump straight to its stock adjuster. ${withBarcode} of ${rows.length} here have one saved.`
        }
        lastCode={lastCode}
        onOpenCamera={() => setCamera(true)}
      />

      {choice && (
        <div
          className="fixed inset-0 z-[60] flex items-end bg-black/50 sm:items-center sm:justify-center"
          onClick={() => setChoice(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="inventory_shelf_title"
            data-ui="panel"
            onClick={(e) => e.stopPropagation()}
            className="w-full border border-[var(--color-border)] bg-[var(--color-surface)] p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:max-w-lg"
          >
            <p className="label-caps text-[var(--color-accent)]">Two shelves</p>
            <h3 id="inventory_shelf_title" className="display mt-1 text-xl">
              <span className="tabular-nums">{choice.code}</span> is on two products. Which one?
            </h3>
            <div className="mt-4 grid gap-2">
              <Button
                type="button"
                className="h-auto min-h-14 justify-start whitespace-normal py-3 text-left"
                onClick={() => {
                  const row = choice.retail
                  setChoice(null)
                  go(row)
                }}
              >
                Retail shelf: {choice.retail.name}
              </Button>
              <Button
                type="button"
                variant="subtle"
                className="h-auto min-h-14 justify-start whitespace-normal py-3 text-left"
                onClick={() => {
                  const row = choice.backbar
                  setChoice(null)
                  go(row)
                }}
              >
                Back bar: {choice.backbar.name}
              </Button>
            </div>
            <div className="mt-4 flex justify-end">
              <Button type="button" size="sm" variant="ghost" onClick={() => setChoice(null)}>
                Cancel
              </Button>
            </div>
          </div>
        </div>
      )}

      {camera && (
        <BarcodeCameraScanner
          title="Find a product"
          onClose={() => setCamera(false)}
          onDetect={(code) => {
            setCamera(false)
            void handleCode(code)
          }}
        />
      )}
    </>
  )
}
