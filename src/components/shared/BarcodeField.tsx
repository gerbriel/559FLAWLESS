'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { Barcode as BarcodeIcon, Camera } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { Button } from '@/components/ui/button'
import { Field, Input } from '@/components/ui/field'
import {
  isValidGtin,
  normalizeBarcode,
  notProductBarcodeMessage,
  readBarcode,
  shelfLabel,
  shelfSide,
} from '@/types/barcode'
import { findBarcodeHolders, sameSideBarcodeMessage, SHARED_CODE_REFUSED } from '@/lib/barcode-holders'
import { BarcodeCameraScanner } from './BarcodeCameraScanner'
import { useCounterpartBarcode } from './useCounterpartBarcode'

/**
 * The barcode on one product.
 *
 * Standalone rather than folded into the product editor, because the code on
 * the bottle is not a studio setting the way a price or a shelf is — it is a
 * fact about the packaging, and the only thing that ever needs to change it is
 * "this is a different bottle now".
 *
 * The field carries `data-barcode-capture` so a page-level scan listener leaves
 * it alone: while this input has focus, a scanner typing into it and pressing
 * Enter should fill the field and save, not be intercepted and looked up.
 *
 * Since 097 a code may be on one retail row and one back-bar row (the same
 * bottle, sold and used). Saving a code the other side already has succeeds
 * and says the other row keeps it; a code already on this side is refused
 * with the product that has it. When the twin on the other side has a code
 * and this one has none, the field offers it as a one-tap fill.
 */

export function BarcodeField({
  productId,
  productName,
  initialBarcode,
  isRetail: isRetailProp,
  onSaved,
}: {
  productId: number
  productName?: string
  /** Which side of 097's rule this product is on. Read with the barcode if not given. */
  isRetail?: boolean
  /** Skip the read if the caller already has it. */
  initialBarcode?: string | null
  onSaved?: (barcode: string | null) => void
}) {
  const router = useRouter()
  const [open, setOpen] = React.useState(false)
  const [value, setValue] = React.useState(initialBarcode ?? '')
  const [saved, setSaved] = React.useState<string | null>(initialBarcode ?? null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [camera, setCamera] = React.useState(false)
  const [loaded, setLoaded] = React.useState(initialBarcode !== undefined)
  const [readRetail, setReadRetail] = React.useState<boolean | undefined>(undefined)
  const [readName, setReadName] = React.useState<string | undefined>(undefined)
  const isRetail = isRetailProp ?? readRetail
  const name = productName ?? readName ?? ''

  // Only read when the caller could not tell us. The editor is usually opened
  // one row at a time, so this is one small query, not one per product on the
  // page.
  React.useEffect(() => {
    const needSide = isRetailProp === undefined && readRetail === undefined
    if ((loaded && !needSide) || !open) return
    let cancelled = false
    void (async () => {
      const { data } = await createClient()
        .from('products')
        .select('barcode, is_retail, name')
        .eq('id', productId)
        .maybeSingle()
      if (cancelled || !data) return
      setReadRetail(data.is_retail)
      setReadName(data.name)
      if (!loaded) {
        setSaved(data.barcode)
        setValue(data.barcode ?? '')
        setLoaded(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [loaded, open, productId, isRetailProp, readRetail])

  const counterpart = useCounterpartBarcode({
    productId,
    name,
    isRetail,
    enabled: open && loaded && saved === null,
  })

  async function write(next: string | null) {
    setBusy(true)
    setError(null)

    // Ask first, with every zero-padded rendering of the code: the index only
    // sees the exact string. A holder on this side blocks the save; one on the
    // other side is the same bottle's twin and keeps its code.
    let sharedWith: string | null = null
    if (next !== null && isRetail !== undefined) {
      const holders = await findBarcodeHolders(next, productId)
      const blocking = holders?.find((h) => h.is_retail === isRetail)
      if (blocking) {
        setBusy(false)
        setError(sameSideBarcodeMessage(blocking))
        return
      }
      const sharing = holders?.find((h) => h.is_retail !== isRetail)
      if (sharing) sharedWith = `${sharing.name} on ${shelfLabel(shelfSide(sharing))} keeps it too.`
    }

    // Selecting the row back is how a refusal becomes visible: RLS does not
    // error on an update that matches nothing, it simply changes nothing.
    const { data, error: writeError } = await createClient()
      .from('products')
      .update({ barcode: next })
      .eq('id', productId)
      .select('id, barcode')

    setBusy(false)

    if (writeError) {
      if (writeError.code === '23505') {
        const holders = next !== null ? await findBarcodeHolders(next, productId) : null
        const blocking = holders?.find((h) => isRetail === undefined || h.is_retail === isRetail)
        setError(
          blocking
            ? sameSideBarcodeMessage(blocking)
            : SHARED_CODE_REFUSED
        )
      } else if (writeError.code === '23514') {
        setError('A barcode is 8 to 14 digits.')
      } else {
        setError(writeError.message || 'Could not save that barcode.')
      }
      return
    }

    if (!data || data.length === 0) {
      setError('Only a manager can change a barcode.')
      return
    }

    const stored = (data[0] as { barcode: string | null }).barcode
    setSaved(stored)
    setValue(stored ?? '')
    onSaved?.(stored)
    toast.success(
      stored ? 'Barcode saved.' : 'Barcode cleared.',
      stored && sharedWith ? { description: sharedWith } : undefined
    )
    router.refresh()
  }

  function submit(e: React.FormEvent) {
    e.preventDefault()
    const reading = readBarcode(value)
    if (reading.kind === 'not_product') {
      // Never fall through to clearing: letters are a refusal, not an empty box.
      setError(notProductBarcodeMessage(reading.text))
      return
    }
    if (reading.kind === 'empty') {
      void write(null)
      return
    }
    const code = reading.code
    if (code.length < 8 || code.length > 14) {
      setError('A barcode is 8 to 14 digits. Check you scanned the whole thing.')
      return
    }
    void write(code)
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex w-full items-center gap-2 py-1 text-left text-xs text-[var(--color-muted)] hover:text-[var(--color-accent)]"
      >
        <BarcodeIcon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} aria-hidden />
        <span className="tabular-nums">{saved ?? 'No barcode'}</span>
        <span className="sr-only">
          , set the barcode for {productName ?? 'this product'}
        </span>
      </button>
    )
  }

  return (
    <div
      data-barcode-capture
      className="space-y-3 border border-[var(--color-border)] bg-[var(--color-surface)] p-4 text-left"
    >
      <p className="label-caps text-[var(--color-muted)]">Barcode</p>

      <form onSubmit={submit} className="space-y-3">
        <Field
          label="On the packaging"
          htmlFor={`barcode_${productId}`}
          hint="Scan it with the field focused, or type the digits under the bars."
          error={error ?? undefined}
        >
          <Input
            id={`barcode_${productId}`}
            inputMode="numeric"
            autoComplete="off"
            maxLength={20}
            value={value}
            onChange={(e) => {
              setValue(e.target.value)
              setError(null)
            }}
            placeholder="0123456789012"
          />
        </Field>

        {counterpart && value.trim() === '' && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setValue(counterpart.barcode)
              void write(counterpart.barcode)
            }}
            className="block w-full border border-dashed border-[var(--color-border)] px-3 py-2 text-left text-sm hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] disabled:opacity-60"
          >
            Use the same barcode as {counterpart.name}:{' '}
            <span className="tabular-nums">{counterpart.barcode}</span>
          </button>
        )}

        {value.length > 0 &&
          normalizeBarcode(value) &&
          !isValidGtin(normalizeBarcode(value)!) && (
            <p className="text-xs text-[var(--color-muted)]">
              The check digit does not match a standard UPC/EAN. That is fine for an
              in-house label. Worth a second scan if it came off a bottle.
            </p>
          )}

        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
          <Button type="button" size="sm" variant="subtle" onClick={() => setCamera(true)}>
            <Camera className="h-4 w-4" strokeWidth={1.75} aria-hidden />
            Camera
          </Button>
          {saved && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void write(null)}
            >
              Clear
            </Button>
          )}
          <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
            Done
          </Button>
        </div>
      </form>

      {camera && (
        <BarcodeCameraScanner
          title={productName ? `Scan ${productName}` : 'Scan a barcode'}
          onClose={() => setCamera(false)}
          onDetect={(code) => {
            setValue(code)
            setError(null)
            setCamera(false)
          }}
        />
      )}
    </div>
  )
}
