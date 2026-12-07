'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import {
  ArrowLeft,
  Camera,
  CameraOff,
  Check,
  PackagePlus,
  Search,
  Trash2,
  Truck,
  X,
  ClipboardList,
} from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/field'
import { Panel } from '@/components/ui/dashboard'
import { Stepper } from '@/components/ui/dashboard-client'
import { cn } from '@/lib/utils'
import { dateKeyInTimeZone } from '@/lib/time'
import {
  barcodeVariants,
  matchProductsByBarcode,
  notProductBarcodeMessage,
  pickShelfMatch,
  readBarcode,
  shelfLabel,
  shelfSide,
  splitHolders,
  type ShelfSide,
} from '@/types/barcode'
import { findBarcodeHolders, sameSideBarcodeMessage, SHARED_CODE_REFUSED, type BarcodeHolder } from '@/lib/barcode-holders'
import {
  bumpLine,
  parseStoredSession,
  planSave,
  PURPOSE_STORAGE_KEY,
  removeLine,
  saveNote,
  sessionStorageKey,
  setLineQty,
  signed,
  tallyTotals,
  wholeQty,
  type ScanPurpose,
  type TallyLine,
} from '@/lib/scan-count'
import { useBarcodeScanner } from './BarcodeScanner'
import { CameraPreview, useBarcodeCamera } from './BarcodeCameraScanner'

/**
 * Scan to count: the grocery-checkout way of counting a shelf.
 *
 * Pick what this is (a stock count sets each shelf to what was scanned; a
 * delivery adds what was scanned), then scan bottle after bottle. Every read
 * is +1 with a beep. A code nobody has seen yet stops and asks which product
 * it is, saves the barcode onto that product, and counts it, so the first
 * count is also how the studio's barcodes get learned. Nothing touches stock
 * until the review, where every change is listed before one call to
 * `apply_stock_count` (095) writes them all and sends the managers one
 * notification instead of one per bottle.
 *
 * Three ways in, all live at once: the phone's camera (stays open), a handheld
 * scanner (it types), and a number field.
 *
 * The tally is kept in this browser's storage under the user and the purpose
 * after every change, so a reload, a dead battery or a closed tab loses
 * nothing; the page offers to resume it.
 *
 * One code, two shelves (097): a barcode can be on a retail row and its
 * back-bar twin. A scan that matches both asks once which shelf (no beep, no
 * count until answered) and the answer is kept for that code for the rest of
 * the session, since a shelf is counted one side at a time. Opened from the
 * Retail or Back bar filter, that side is taken without asking. Either way the
 * choice shows with a Change control.
 */

export interface CountProduct {
  id: number
  name: string
  sku: string | null
  barcode: string | null
  stock_qty: number
  unit: string
  /** Shipped by the brand. Never swept to zero by "set the rest to 0". */
  external: boolean
  is_retail: boolean
  is_professional: boolean
}

type Phase = 'closed' | 'choose' | 'scanning' | 'review'

/** A code on both sides, and which one this session is counting. */
interface ShelfMemory {
  side: ShelfSide
  retail: CountProduct
  backbar: CountProduct
}

function pairKey(retail: { id: number }, backbar: { id: number }): string {
  return `${retail.id}-${backbar.id}`
}

/** Long enough that a bottle held in frame counts once; short enough to scan the next one. */
const CAMERA_REPEAT_GUARD_MS = 1200
const FLASH_MS = 1200
const NOTICE_MS = 3500

const PURPOSE_COPY: Record<ScanPurpose, { title: string; choice: string; detail: string }> = {
  count: {
    title: 'Recount inventory',
    choice: 'Recount inventory (set shelf to what I scan)',
    detail: 'Scan every bottle on the shelf. Each product is set to the number you scanned.',
  },
  delivery: {
    title: 'Receive shipment',
    choice: 'Receive shipment (add what I scan)',
    detail: 'Scan each bottle out of the box. What you scan is added to what is already on the shelf.',
  },
}

// ── Browser storage, wrapped so a private window cannot break the page ──

const STORAGE_EVENT = 'flawless:scan-count-storage'

function storageGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function storageSet(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, value)
  } catch {
    // Storage is a convenience here; the count itself still works.
  }
  window.dispatchEvent(new Event(STORAGE_EVENT))
}

function subscribeStorage(onChange: () => void) {
  window.addEventListener('storage', onChange)
  window.addEventListener(STORAGE_EVENT, onChange)
  return () => {
    window.removeEventListener('storage', onChange)
    window.removeEventListener(STORAGE_EVENT, onChange)
  }
}

/** The raw stored session for one purpose; null on the server. */
function useStoredRaw(key: string): string | null {
  return React.useSyncExternalStore(
    subscribeStorage,
    () => storageGet(key),
    () => null
  )
}

// ── Sound ─────────────────────────────────────────────────────

/**
 * A generated tone, no file. One short high beep for a count, two falling
 * tones for "stop, this one is new". iOS only lets audio start inside a tap,
 * so the context is created by the Start button and reused.
 */
function beep(ctx: AudioContext | null, kind: 'ok' | 'new') {
  if (!ctx) return
  try {
    if (ctx.state === 'suspended') void ctx.resume()
    const now = ctx.currentTime
    const tones: [number, number, number][] =
      kind === 'ok'
        ? [[1760, 0, 0.08]]
        : [
            [660, 0, 0.12],
            [440, 0.14, 0.16],
          ]
    for (const [freq, start, dur] of tones) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.value = freq
      gain.gain.setValueAtTime(0.0001, now + start)
      gain.gain.exponentialRampToValueAtTime(0.3, now + start + 0.01)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + start + dur)
      osc.connect(gain).connect(ctx.destination)
      osc.start(now + start)
      osc.stop(now + start + dur + 0.02)
    }
  } catch {
    // No sound is a missing nicety, not a failed count.
  }
}

function productMatches(p: CountProduct, query: string): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return false
  const hay = `${p.name} ${p.sku ?? ''} ${p.barcode ?? ''}`.toLowerCase()
  return terms.every((t) => hay.includes(t))
}

/** A search over the active catalogue that hands back the product picked. */
function ProductPicker({
  products,
  onPick,
  label,
  note,
}: {
  products: readonly CountProduct[]
  onPick: (product: CountProduct) => void
  label: string
  note?: (product: CountProduct) => string | null
}) {
  const [query, setQuery] = React.useState('')
  const matches = query.trim() === '' ? [] : products.filter((p) => productMatches(p, query)).slice(0, 8)

  return (
    <div>
      <label className="relative block">
        <span className="sr-only">{label}</span>
        <Search
          className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--color-muted)]"
          strokeWidth={1.5}
          aria-hidden
        />
        <input
          type="search"
          data-ui="input"
          autoComplete="off"
          // A handheld scan typed into this box is taken back out by the
          // session's listener and counted, not searched for.
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={label}
          className="min-h-11 w-full border border-[var(--color-border)] bg-[var(--color-surface)] py-2.5 pl-10 pr-3 text-base outline-none placeholder:text-[var(--color-muted)] focus:border-[var(--color-accent)] sm:text-sm"
        />
      </label>
      {query.trim() !== '' && (
        <ul className="mt-2 max-h-72 overflow-y-auto">
          {matches.length === 0 ? (
            <li className="px-1 py-3 text-sm text-[var(--color-muted)]">
              No active product matches that.
            </li>
          ) : (
            matches.map((p) => {
              const extra = note?.(p) ?? null
              return (
                <li key={p.id}>
                  <button
                    type="button"
                    onClick={() => {
                      onPick(p)
                      setQuery('')
                    }}
                    className="flex min-h-12 w-full items-center gap-3 border-b border-[var(--color-border)] px-1 py-2 text-left last:border-b-0 hover:text-[var(--color-accent)]"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">{p.name}</span>
                      {extra && (
                        <span className="block truncate text-xs text-[var(--color-muted)]">{extra}</span>
                      )}
                    </span>
                    <span className="flex shrink-0 gap-1">
                      {p.is_retail && (
                        <Badge tone="neutral" size="sm">
                          Retail
                        </Badge>
                      )}
                      {p.is_professional && (
                        <Badge tone="accent" size="sm">
                          Back bar
                        </Badge>
                      )}
                    </span>
                  </button>
                </li>
              )
            })
          )}
        </ul>
      )}
    </div>
  )
}

/** The camera, embedded in the session rather than in a modal. Mounted = on. */
function SessionCamera({
  onCode,
  onRejected,
  flash,
}: {
  onCode: (code: string) => void
  onRejected: (text: string) => void
  flash: { name: string; key: number } | null
}) {
  const { videoRef, supported, error, notice } = useBarcodeCamera({
    onDetect: (code) => {
      onCode(code)
      return false
    },
    onRejected,
    repeatGuardMs: CAMERA_REPEAT_GUARD_MS,
    holdGuard: true,
  })

  if (!supported) {
    return (
      <p className="text-sm text-[var(--color-muted)]">
        This browser has no camera access here. A handheld scanner works, and so does typing
        the number below.
      </p>
    )
  }

  return (
    <div>
      <div className="relative">
        <CameraPreview videoRef={videoRef} notice={notice} className="rounded-[var(--radius-tile)]" />
        {flash && (
          <div
            key={flash.key}
            className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center px-3"
          >
            <span className="max-w-full truncate rounded-full bg-emerald-600 px-4 py-1.5 text-sm font-medium text-white shadow-lg">
              +1 {flash.name}
            </span>
          </div>
        )}
      </div>
      {error ? (
        <p className="mt-2 text-sm text-red-700 dark:text-red-400">{error}</p>
      ) : (
        <p className="mt-2 text-xs text-[var(--color-muted)]">
          Hold each barcode in the box, 15 to 20 cm away. Move the bottle out of view before
          scanning the next one of the same product.
        </p>
      )}
    </div>
  )
}

export function ScanCountSession({
  userId,
  products,
  scope,
  timeZone,
  preferredSide = null,
}: {
  userId: string
  /** Every active product, retail and back bar. */
  products: CountProduct[]
  /** The products the Inventory filter is showing: what "set the rest to 0" may touch. */
  scope: { label: string; ids: number[] }
  timeZone: string
  /** The Inventory filter the session was opened from, when it names a side. */
  preferredSide?: ShelfSide | null
}) {
  const router = useRouter()
  const [phase, setPhase] = React.useState<Phase>('closed')
  const [purpose, setPurpose] = React.useState<ScanPurpose>('count')
  const [lines, setLines] = React.useState<TallyLine[]>([])
  const [startedAt, setStartedAt] = React.useState(0)
  const [cameraOn, setCameraOn] = React.useState(false)
  const [typed, setTyped] = React.useState('')
  const [typedError, setTypedError] = React.useState<string | null>(null)

  // Barcodes saved during this session, laid over the page's copy so the next
  // scan of the same bottle is known without waiting for a refresh.
  const [learned, setLearned] = React.useState<Record<number, string>>({})
  const [skipped, setSkipped] = React.useState<string[]>([])

  const [unknown, setUnknown] = React.useState<{ code: string } | null>(null)
  const [replacing, setReplacing] = React.useState<CountProduct | null>(null)
  // The product the last save attempt was for, so a refusal can still count it.
  const [picked, setPicked] = React.useState<CountProduct | null>(null)
  const [assignBusy, setAssignBusy] = React.useState(false)
  const [assignError, setAssignError] = React.useState<string | null>(null)
  // The picked product's twin on the other side already has the code: say so
  // and ask before saving it on both.
  const [sharing, setSharing] = React.useState<{ product: CountProduct; holder: BarcodeHolder } | null>(
    null
  )

  // Codes on two rows: the open question, and the answers so far this session.
  const [shelfAsk, setShelfAsk] = React.useState<{ code: string; retail: CountProduct; backbar: CountProduct } | null>(
    null
  )
  const [shelves, setShelves] = React.useState<Record<string, ShelfMemory>>({})

  const [flash, setFlash] = React.useState<{ id: number; name: string; key: number } | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const flashTimer = React.useRef<number | null>(null)
  const noticeTimer = React.useRef<number | null>(null)
  const audioRef = React.useRef<AudioContext | null>(null)

  const [addOpen, setAddOpen] = React.useState(false)
  const [addPick, setAddPick] = React.useState<CountProduct | null>(null)
  const [addQty, setAddQty] = React.useState('1')

  const [current, setCurrent] = React.useState<Map<number, number> | null>(null)
  const [zeroRest, setZeroRest] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [failures, setFailures] = React.useState<{ name: string; error: string }[]>([])
  const [confirmDiscard, setConfirmDiscard] = React.useState(false)

  const savedCountRaw = useStoredRaw(sessionStorageKey(userId, 'count'))
  const savedDeliveryRaw = useStoredRaw(sessionStorageKey(userId, 'delivery'))
  const saved: Record<ScanPurpose, ReturnType<typeof parseStoredSession>> = {
    count: parseStoredSession(savedCountRaw, 'count'),
    delivery: parseStoredSession(savedDeliveryRaw, 'delivery'),
  }

  const catalogue = React.useMemo(
    () => products.map((p) => (learned[p.id] !== undefined ? { ...p, barcode: learned[p.id] } : p)),
    [products, learned]
  )
  const byId = React.useMemo(() => new Map(catalogue.map((p) => [p.id, p])), [catalogue])

  // Every change to the tally is written down at once: a reload, a closed tab
  // or a flat battery must not cost anyone a shelf.
  React.useEffect(() => {
    if (phase !== 'scanning' && phase !== 'review') return
    const key = sessionStorageKey(userId, purpose)
    storageSet(
      key,
      lines.length === 0 ? null : JSON.stringify({ v: 1, purpose, startedAt, lines })
    )
  }, [lines, phase, purpose, startedAt, userId])

  // The page underneath must not scroll while the session covers it.
  React.useEffect(() => {
    if (phase === 'closed') return
    const root = document.documentElement
    const before = root.style.overflow
    root.style.overflow = 'hidden'
    return () => {
      root.style.overflow = before
    }
  }, [phase])

  React.useEffect(
    () => () => {
      if (flashTimer.current !== null) window.clearTimeout(flashTimer.current)
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current)
      void audioRef.current?.close().catch(() => {})
    },
    []
  )

  function ensureAudio() {
    if (audioRef.current) {
      if (audioRef.current.state === 'suspended') void audioRef.current.resume()
      return
    }
    try {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (Ctor) audioRef.current = new Ctor()
    } catch {
      audioRef.current = null
    }
  }

  function showNotice(text: string) {
    setNotice(text)
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => setNotice(null), NOTICE_MS)
  }

  function countOne(product: { id: number; name: string }, n = 1) {
    setLines((cur) => bumpLine(cur, product, Date.now(), n))
    beep(audioRef.current, 'ok')
    navigator.vibrate?.(30)
    setFlash({ id: product.id, name: product.name, key: Date.now() })
    if (flashTimer.current !== null) window.clearTimeout(flashTimer.current)
    flashTimer.current = window.setTimeout(() => setFlash(null), FLASH_MS)
  }

  function handleCode(code: string) {
    if (phase !== 'scanning') return
    if (unknown) {
      // One question at a time. The camera keeps this bottle in its guard, so
      // it will not come back by itself; scan it again once this is answered.
      if (code !== unknown.code) showNotice(`Not counted: ${code}. Answer the new barcode first.`)
      return
    }
    if (shelfAsk) {
      if (code !== shelfAsk.code) showNotice(`Not counted: ${code}. Pick a shelf for ${shelfAsk.code} first.`)
      return
    }
    const matches = matchProductsByBarcode(code, catalogue)
    const both = pickShelfMatch(matches)
    if (both.kind === 'choose') {
      const key = pairKey(both.retail, both.backbar)
      const side = shelves[key]?.side ?? preferredSide
      if (!side) {
        // No beep and no count: the bottle has not been counted yet.
        setShelfAsk({ code, retail: both.retail, backbar: both.backbar })
        return
      }
      if (!shelves[key]) {
        setShelves((cur) => ({ ...cur, [key]: { side, retail: both.retail, backbar: both.backbar } }))
      }
      countOne(side === 'retail' ? both.retail : both.backbar)
      return
    }
    if (both.kind === 'one') {
      countOne(both.product)
      return
    }
    if (skipped.includes(code)) {
      showNotice(`Skipped code ${code}. Not counted.`)
      return
    }
    beep(audioRef.current, 'new')
    setAssignError(null)
    setReplacing(null)
    setSharing(null)
    setPicked(null)
    setUnknown({ code })
  }

  function chooseShelf(side: ShelfSide) {
    if (!shelfAsk) return
    const { retail, backbar } = shelfAsk
    setShelves((cur) => ({ ...cur, [pairKey(retail, backbar)]: { side, retail, backbar } }))
    setShelfAsk(null)
    countOne(side === 'retail' ? retail : backbar)
  }

  /** Flip a remembered shelf. Only what is scanned from now on is affected. */
  function flipShelf(key: string) {
    setShelves((cur) => {
      const memo = cur[key]
      if (!memo) return cur
      return { ...cur, [key]: { ...memo, side: memo.side === 'retail' ? 'backbar' : 'retail' } }
    })
  }

  function handleRejected(text: string) {
    if (phase !== 'scanning') return
    showNotice(notProductBarcodeMessage(text))
  }

  useBarcodeScanner({
    enabled: phase === 'scanning',
    exclusive: true,
    onScan: (scan) => handleCode(scan.code),
    onRejected: handleRejected,
  })

  // ── Opening, resuming, closing ──────────────────────────────

  function start(which: ScanPurpose) {
    ensureAudio()
    storageSet(PURPOSE_STORAGE_KEY, which)
    const resume = saved[which]
    setPurpose(which)
    setLines(resume?.lines ?? [])
    setStartedAt(resume?.startedAt || Date.now())
    setUnknown(null)
    setShelfAsk(null)
    setShelves({})
    setSharing(null)
    setFailures([])
    setNotice(null)
    setCurrent(null)
    setZeroRest(false)
    setConfirmDiscard(false)
    // Phones open with the camera; a desk with a handheld scanner does not need it.
    let coarse = false
    try {
      coarse = window.matchMedia('(pointer: coarse)').matches
    } catch {
      coarse = false
    }
    setCameraOn(coarse)
    setPhase('scanning')
  }

  function close() {
    // The tally stays in storage; "Resume count" brings it back.
    setPhase('closed')
    setUnknown(null)
    setShelfAsk(null)
    setCameraOn(false)
  }

  function discard() {
    storageSet(sessionStorageKey(userId, purpose), null)
    setLines([])
    setFailures([])
    setUnknown(null)
    setCameraOn(false)
    setConfirmDiscard(false)
    setPhase('closed')
    toast.message(`${PURPOSE_COPY[purpose].title} discarded. Nothing was saved.`)
  }

  function discardSaved(which: ScanPurpose) {
    storageSet(sessionStorageKey(userId, which), null)
  }

  // ── The new-barcode question ────────────────────────────────

  function finishUnknown(product: CountProduct, message?: string) {
    countOne(product)
    setUnknown(null)
    setReplacing(null)
    setSharing(null)
    setPicked(null)
    setAssignError(null)
    if (message) showNotice(message)
  }

  async function assignBarcode(product: CountProduct, shareConfirmed = false) {
    if (!unknown) return
    const code = unknown.code
    if (code.length < 8 || code.length > 14) {
      finishUnknown(product, `Counted ${product.name}. The code was not saved: a product barcode is 8 to 14 digits.`)
      return
    }

    setPicked(product)
    setAssignBusy(true)
    setAssignError(null)
    const supabase = createClient()

    // Another product may already carry the same number in another form (a
    // leading zero), or an archived one may hold it. The unique index only
    // sees the exact string, so ask first rather than end up with two. Since
    // 097 a holder on the other side (retail vs back bar) is the same bottle's
    // twin and may keep it; one on the same side blocks.
    const holders = await findBarcodeHolders(code, product.id)
    if (holders === null) {
      setAssignBusy(false)
      setAssignError('Could not check that barcode. Try again, or count it without saving the code.')
      return
    }
    const { blocking, sharing: twin } = splitHolders(holders, product)
    if (blocking) {
      setAssignBusy(false)
      setAssignError(
        `${sameSideBarcodeMessage(blocking)} Count it without saving the code, or fix the barcode on that product first.`
      )
      return
    }
    if (twin && !shareConfirmed) {
      setAssignBusy(false)
      setReplacing(null)
      setSharing({ product, holder: twin })
      return
    }

    // The same write BarcodeField makes. Selecting the row back is how a
    // refusal shows: RLS does not error on an update that matches nothing.
    const { data, error } = await supabase
      .from('products')
      .update({ barcode: code })
      .eq('id', product.id)
      .select('id, barcode')

    setAssignBusy(false)

    if (error) {
      setAssignError(
        error.code === '23505'
          ? shareConfirmed
            ? SHARED_CODE_REFUSED
            : `Another product on ${shelfLabel(shelfSide(product))} already has that barcode. A barcode can be on one retail product and one back-bar product.`
          : error.code === '23514'
            ? 'A barcode is 8 to 14 digits.'
            : error.message || 'Could not save that barcode.'
      )
      return
    }
    if (!data || data.length === 0) {
      setAssignError('You cannot change barcodes. Count it without saving the code, or ask a manager.')
      return
    }

    const stored = data[0].barcode ?? code
    setLearned((cur) => ({ ...cur, [product.id]: stored }))
    finishUnknown(product, `Saved barcode ${stored} on ${product.name}.`)
  }

  function pickForUnknown(product: CountProduct) {
    if (!unknown) return
    const already = product.barcode
    if (already && !barcodeVariants(already).includes(unknown.code)) {
      setReplacing(product)
      return
    }
    void assignBarcode(product)
  }

  function skipUnknown() {
    if (!unknown) return
    setSkipped((cur) => [...cur, unknown.code])
    setUnknown(null)
    setReplacing(null)
    setSharing(null)
    setPicked(null)
    setAssignError(null)
  }

  // ── Typed number and adding by hand ─────────────────────────

  function submitTyped(e: React.FormEvent) {
    e.preventDefault()
    const reading = readBarcode(typed)
    if (reading.kind === 'not_product') {
      setTypedError(notProductBarcodeMessage(reading.text))
      return
    }
    if (reading.kind === 'empty' || reading.code.length < 8) {
      setTypedError('A barcode is at least 8 digits.')
      return
    }
    setTypedError(null)
    setTyped('')
    handleCode(reading.code)
  }

  function addByHand(e: React.FormEvent) {
    e.preventDefault()
    if (!addPick) return
    const n = wholeQty(Number(addQty))
    if (n <= 0) {
      toast.error('Add at least one.')
      return
    }
    countOne(addPick, n)
    setAddPick(null)
    setAddQty('1')
  }

  // ── Review and save ─────────────────────────────────────────

  const scopeProducts = scope.ids
    .map((id) => byId.get(id))
    .filter((p): p is CountProduct => p !== undefined && !p.external)

  async function openReview() {
    if (lines.length === 0) return
    setBusy(true)
    // Read the shelf now, not when the page loaded: a sale during the count
    // must not be undone by it.
    const ids = [...new Set([...lines.map((l) => l.productId), ...scopeProducts.map((p) => p.id)])]
    const { data, error } = await createClient().from('products').select('id, stock_qty').in('id', ids)
    setBusy(false)
    if (error || !data) {
      toast.error('Could not read the current stock. Check the connection and try again.')
      return
    }
    setCurrent(new Map(data.map((r) => [r.id, Number(r.stock_qty)])))
    setPhase('review')
  }

  const plan =
    phase === 'review' && current
      ? planSave(purpose, lines, current, purpose === 'count' && zeroRest ? scopeProducts : null)
      : null

  async function save() {
    if (!plan || plan.rpcLines.length === 0) return
    setBusy(true)
    const note = saveNote(purpose, dateKeyInTimeZone(new Date(), timeZone))
    const { data, error } = await createClient().rpc('apply_stock_count', {
      p_lines: plan.rpcLines,
      p_reason: purpose === 'count' ? 'count_correction' : 'received',
      p_note: note,
    })
    setBusy(false)

    if (error || !data) {
      // Nothing was written; the whole tally is still here and still stored.
      toast.error(error?.message || 'Could not save the count. Nothing was changed.')
      return
    }

    const failedIds = new Set(data.failed.map((f) => Number(f.product_id)))
    if (failedIds.size === 0) {
      storageSet(sessionStorageKey(userId, purpose), null)
      setLines([])
      setPhase('closed')
      setCameraOn(false)
      toast.success(
        purpose === 'count'
          ? `Count saved. ${data.products} ${data.products === 1 ? 'product' : 'products'}, ${data.changed} changed.`
          : `Delivery saved. ${data.changed} ${data.changed === 1 ? 'product' : 'products'} added to.`
      )
      router.refresh()
      return
    }

    // Keep only what did not land, so it can be fixed and saved again. A
    // product being set to zero comes back as a line of zero, which means the
    // same thing in a count.
    const zeroedFailed = plan.changes.filter((c) => c.zeroed && failedIds.has(c.productId))
    const keep = lines.filter((l) => failedIds.has(l.productId))
    setLines([
      ...keep,
      ...zeroedFailed.map((c) => ({ productId: c.productId, name: c.name, qty: 0, at: 0 })),
    ])
    setFailures(
      data.failed.map((f) => ({
        name: byId.get(Number(f.product_id))?.name ?? `Product ${String(f.product_id)}`,
        error: f.error,
      }))
    )
    setZeroRest(false)
    setPhase('scanning')
    toast.error(
      `${data.failed.length} of ${plan.rpcLines.length} could not be saved. They are still in the count.`
    )
    router.refresh()
  }

  // ── Render ──────────────────────────────────────────────────

  const totals = tallyTotals(lines)
  const copy = PURPOSE_COPY[purpose]

  // Two jobs, two buttons: a recount sets the shelf to what is scanned, a
  // shipment adds to it. Each goes straight in, and picks up its own
  // unfinished tally if there is one.
  const launcher = (
    <div className="flex flex-wrap items-center gap-2.5">
      <Button type="button" variant="accent" onClick={() => start('count')}>
        <ClipboardList className="h-4 w-4" strokeWidth={1.75} aria-hidden />
        {PURPOSE_COPY.count.title}
        {saved.count && (
          <span className="tabular-nums"> ({tallyTotals(saved.count.lines).units} in progress)</span>
        )}
      </Button>
      <Button type="button" variant="subtle" onClick={() => start('delivery')}>
        <Truck className="h-4 w-4" strokeWidth={1.75} aria-hidden />
        {PURPOSE_COPY.delivery.title}
        {saved.delivery && (
          <span className="tabular-nums"> ({tallyTotals(saved.delivery.lines).units} in progress)</span>
        )}
      </Button>
    </div>
  )

  if (phase === 'closed') return launcher

  return (
    <>
      {launcher}
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="scan_count_title"
        className="fixed inset-0 z-[60] flex h-[100dvh] flex-col bg-[var(--color-background)] text-[var(--color-foreground)]"
      >
        {/* ── Header ── */}
        <div className="flex items-center gap-3 border-b border-[var(--color-border)] px-4 py-3 sm:px-6">
          {phase === 'review' ? (
            <button
              type="button"
              onClick={() => setPhase('scanning')}
              className="-ml-2 flex h-11 w-11 items-center justify-center text-[var(--color-muted)] hover:text-[var(--color-foreground)]"
              aria-label="Back to scanning"
            >
              <ArrowLeft className="h-5 w-5" strokeWidth={1.5} />
            </button>
          ) : null}
          <div className="min-w-0 flex-1">
            <p className="label-caps text-[var(--color-accent)]">
              {phase === 'choose' ? 'Scan to count' : phase === 'review' ? 'Review' : 'Scanning'}
            </p>
            <h2 id="scan_count_title" className="display truncate text-2xl">
              {phase === 'choose' ? 'What are you counting?' : copy.title}
            </h2>
          </div>
          <button
            type="button"
            onClick={close}
            className="-mr-2 flex h-11 w-11 items-center justify-center text-[var(--color-muted)] hover:text-[var(--color-foreground)]"
            aria-label={lines.length > 0 ? 'Close. The count is kept for later.' : 'Close'}
          >
            <X className="h-5 w-5" strokeWidth={1.5} />
          </button>
        </div>

        {/* ── Body ── */}
        <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-6">
          <div className="mx-auto w-full max-w-2xl space-y-5">
            {phase === 'choose' && (
              <div role="radiogroup" aria-label="What are you counting?" className="space-y-3">
                {(['count', 'delivery'] as const).map((which) => {
                  const active = purpose === which
                  const inProgress = saved[which]
                  const Icon = which === 'count' ? ClipboardList : Truck
                  return (
                    <div key={which}>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={active}
                        onClick={() => setPurpose(which)}
                        data-ui="panel"
                        className={cn(
                          'flex w-full items-start gap-4 border p-5 text-left transition-colors',
                          active
                            ? 'border-[var(--color-foreground)] bg-[var(--color-surface)]'
                            : 'border-[var(--color-border)] bg-[var(--color-surface)] hover:border-[var(--color-accent)]'
                        )}
                      >
                        <Icon className="mt-0.5 h-5 w-5 shrink-0 text-[var(--color-accent)]" strokeWidth={1.5} aria-hidden />
                        <span className="min-w-0 flex-1">
                          <span className="block font-medium">{PURPOSE_COPY[which].choice}</span>
                          <span className="mt-1 block text-sm text-[var(--color-muted)]">
                            {PURPOSE_COPY[which].detail}
                          </span>
                          {inProgress && (
                            <span className="mt-2 block text-sm text-[var(--color-clay-deep)] dark:text-[var(--color-accent)]">
                              In progress: {inProgress.lines.length}{' '}
                              {inProgress.lines.length === 1 ? 'product' : 'products'},{' '}
                              {tallyTotals(inProgress.lines).units} scanned. Starting picks it up.
                            </span>
                          )}
                        </span>
                        <span
                          aria-hidden
                          className={cn(
                            'mt-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border',
                            active
                              ? 'border-[var(--color-foreground)] bg-[var(--color-foreground)] text-[var(--color-background)]'
                              : 'border-[var(--color-border)]'
                          )}
                        >
                          {active && <Check className="h-3 w-3" strokeWidth={2.5} />}
                        </span>
                      </button>
                      {inProgress && (
                        <button
                          type="button"
                          onClick={() => discardSaved(which)}
                          className="mt-1.5 px-1 text-xs text-[var(--color-muted)] underline-offset-2 hover:text-red-700 hover:underline"
                        >
                          Throw away the {PURPOSE_COPY[which].title.toLowerCase()} in progress
                        </button>
                      )}
                    </div>
                  )
                })}
                <p className="text-xs text-[var(--color-muted)]">
                  Nothing changes until you review and save. A barcode the studio has not seen
                  yet asks which product it is, once, and is remembered after that.
                </p>
              </div>
            )}

            {phase === 'scanning' && (
              <>
                {failures.length > 0 && (
                  <Panel className="border-red-600/40 p-4">
                    <p className="text-sm font-medium text-red-800 dark:text-red-400">
                      These were not saved and are still in the count:
                    </p>
                    <ul className="mt-2 space-y-1 text-sm">
                      {failures.map((f, i) => (
                        <li key={`${f.name}-${i}`}>
                          {f.name}: <span className="text-[var(--color-muted)]">{f.error}</span>
                        </li>
                      ))}
                    </ul>
                  </Panel>
                )}

                <Panel className="p-4">
                  {cameraOn ? (
                    <SessionCamera
                      onCode={handleCode}
                      onRejected={handleRejected}
                      flash={flash ? { name: flash.name, key: flash.key } : null}
                    />
                  ) : (
                    <p className="text-sm text-[var(--color-muted)]">
                      A handheld scanner is listening: just scan. Or turn the camera on.
                    </p>
                  )}

                  <div className="mt-4 flex flex-wrap items-start gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="subtle"
                      onClick={() => {
                        ensureAudio()
                        setCameraOn((on) => !on)
                      }}
                    >
                      {cameraOn ? (
                        <CameraOff className="h-4 w-4" strokeWidth={1.75} aria-hidden />
                      ) : (
                        <Camera className="h-4 w-4" strokeWidth={1.75} aria-hidden />
                      )}
                      {cameraOn ? 'Camera off' : 'Camera on'}
                    </Button>
                    <form onSubmit={submitTyped} className="flex min-w-0 flex-1 gap-2">
                      <label className="min-w-0 flex-1">
                        <span className="sr-only">Type the barcode number</span>
                        <Input
                          inputMode="numeric"
                          autoComplete="off"
                          value={typed}
                          onChange={(e) => {
                            setTyped(e.target.value)
                            setTypedError(null)
                          }}
                          placeholder="Or type the number"
                          className="min-h-9"
                        />
                      </label>
                      <Button type="submit" size="sm" variant="subtle">
                        Add
                      </Button>
                    </form>
                  </div>
                  {typedError && (
                    <p className="mt-2 text-sm text-red-700 dark:text-red-400">{typedError}</p>
                  )}

                  <p className="mt-3 min-h-5 text-sm" aria-live="polite">
                    {flash ? (
                      <span className="text-emerald-800 dark:text-emerald-400">+1 {flash.name}</span>
                    ) : notice ? (
                      <span className="text-amber-800 dark:text-amber-400">{notice}</span>
                    ) : null}
                  </p>

                  {Object.keys(shelves).length > 0 && (
                    <ul className="mt-2 space-y-1">
                      {Object.entries(shelves).map(([key, memo]) => (
                        <li key={key} className="flex flex-wrap items-center gap-x-2 text-xs text-[var(--color-muted)]">
                          <span className="min-w-0 truncate">
                            {(memo.side === 'retail' ? memo.retail : memo.backbar).name}. Counting as{' '}
                            {memo.side === 'retail' ? 'retail' : 'back bar'}.
                          </span>
                          <button
                            type="button"
                            onClick={() => flipShelf(key)}
                            className="min-h-8 underline underline-offset-2 hover:text-[var(--color-accent)]"
                            aria-label={`Change: count ${memo.retail.name} as ${memo.side === 'retail' ? 'back bar' : 'retail'} from now on`}
                          >
                            Change
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </Panel>

                <div>
                  <button
                    type="button"
                    onClick={() => setAddOpen((o) => !o)}
                    aria-expanded={addOpen}
                    className="flex min-h-11 items-center gap-2 text-sm text-[var(--color-muted)] hover:text-[var(--color-accent)]"
                  >
                    <PackagePlus className="h-4 w-4" strokeWidth={1.75} aria-hidden />
                    Add a product by hand (no barcode)
                  </button>
                  {addOpen && (
                    <Panel className="mt-2 p-4">
                      {addPick ? (
                        <form onSubmit={addByHand} className="flex flex-wrap items-center gap-3">
                          <p className="min-w-0 flex-1 truncate text-sm">{addPick.name}</p>
                          <label className="w-20">
                            <span className="sr-only">How many</span>
                            <Input
                              inputMode="numeric"
                              value={addQty}
                              onChange={(e) => setAddQty(e.target.value.replace(/[^0-9]/g, ''))}
                              className="min-h-9 text-center"
                            />
                          </label>
                          <Button type="submit" size="sm">
                            Add
                          </Button>
                          <Button type="button" size="sm" variant="ghost" onClick={() => setAddPick(null)}>
                            Change
                          </Button>
                        </form>
                      ) : (
                        <ProductPicker
                          products={catalogue}
                          onPick={(p) => setAddPick(p)}
                          label="Search products to add"
                        />
                      )}
                    </Panel>
                  )}
                </div>

                {lines.length === 0 ? (
                  <p className="py-6 text-center text-sm text-[var(--color-muted)]">
                    Nothing scanned yet. Each bottle you scan shows up here.
                  </p>
                ) : (
                  <Panel className="overflow-hidden">
                    <ul>
                      {lines.map((line) => {
                        const product = byId.get(line.productId)
                        const shelf = product ? Number(product.stock_qty) : null
                        const lit = flash?.id === line.productId
                        return (
                          <li
                            key={line.productId}
                            className={cn(
                              'flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-[var(--color-border)] px-4 py-3 transition-colors duration-700 last:border-b-0',
                              lit && 'bg-[var(--color-clay-soft)] duration-0 dark:bg-[var(--color-background)]'
                            )}
                          >
                            <div className="min-w-0 flex-1 basis-48">
                              <p className="truncate text-sm">{line.name}</p>
                              <p className="text-xs tabular-nums text-[var(--color-muted)]">
                                {shelf === null
                                  ? `Scanned ${line.qty}`
                                  : purpose === 'count'
                                    ? `Shelf ${shelf}, scanned ${line.qty}, change ${signed(line.qty - shelf)}`
                                    : `On hand ${shelf}, adding ${line.qty}, then ${shelf + line.qty}`}
                              </p>
                            </div>
                            <div className="flex items-center gap-1 [&_button]:h-11 [&_button]:w-11 sm:[&_button]:h-9 sm:[&_button]:w-9">
                              <Stepper
                                value={line.qty}
                                min={0}
                                onChange={(n) => setLines((cur) => setLineQty(cur, line.productId, n))}
                                label={`${line.name} scanned`}
                              />
                              <button
                                type="button"
                                onClick={() => setLines((cur) => removeLine(cur, line.productId))}
                                className="flex items-center justify-center text-[var(--color-muted)] hover:text-red-700"
                                aria-label={`Remove ${line.name} from the count`}
                              >
                                <Trash2 className="h-4 w-4" strokeWidth={1.5} />
                              </button>
                            </div>
                          </li>
                        )
                      })}
                    </ul>
                  </Panel>
                )}
              </>
            )}

            {phase === 'review' && plan && (
              <>
                <p className="text-sm text-[var(--color-muted)]">
                  {purpose === 'count'
                    ? 'Each product below is set to what you scanned. Stock was read again just now, so a sale during the count is not undone.'
                    : 'Each product below goes up by what you scanned.'}
                </p>

                {plan.changes.filter((c) => !c.zeroed).length === 0 ? (
                  <Panel className="p-4 text-sm text-[var(--color-muted)]">
                    {purpose === 'count'
                      ? 'Every product you scanned already matches the shelf.'
                      : 'Nothing to add. Every line is at zero.'}
                  </Panel>
                ) : (
                  <Panel className="overflow-hidden">
                    <ul>
                      {plan.changes
                        .filter((c) => !c.zeroed)
                        .map((c) => (
                          <li
                            key={c.productId}
                            className="flex items-center gap-3 border-b border-[var(--color-border)] px-4 py-3 last:border-b-0"
                          >
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-sm">{c.name}</p>
                              <p className="text-xs tabular-nums text-[var(--color-muted)]">
                                {purpose === 'count'
                                  ? `Shelf ${c.current}, scanned ${c.scanned}`
                                  : `On hand ${c.current}, adding ${c.scanned}`}
                              </p>
                            </div>
                            <span
                              className={cn(
                                'shrink-0 text-sm font-medium tabular-nums',
                                c.change < 0 ? 'text-red-700 dark:text-red-400' : 'text-emerald-800 dark:text-emerald-400'
                              )}
                            >
                              {signed(c.change)}
                            </span>
                          </li>
                        ))}
                    </ul>
                  </Panel>
                )}

                {plan.unchanged.length > 0 && (
                  <p className="text-sm text-[var(--color-muted)]">
                    {plan.unchanged.length} {plan.unchanged.length === 1 ? 'product' : 'products'}{' '}
                    {purpose === 'count' ? 'already match the shelf' : 'at zero'} and{' '}
                    {plan.unchanged.length === 1 ? 'is' : 'are'} left as {plan.unchanged.length === 1 ? 'it is' : 'they are'}.
                  </p>
                )}

                {purpose === 'count' && (
                  <Panel className="p-4">
                    <label className="flex items-start gap-3">
                      <input
                        type="checkbox"
                        checked={zeroRest}
                        onChange={(e) => setZeroRest(e.target.checked)}
                        className="mt-1 h-5 w-5 shrink-0 accent-[var(--color-accent)]"
                      />
                      <span className="text-sm">
                        <span className="block">Also set products I did not scan to 0</span>
                        <span className="mt-0.5 block text-[var(--color-muted)]">
                          Only within {scope.label} ({scopeProducts.length}{' '}
                          {scopeProducts.length === 1 ? 'product' : 'products'}). To count a
                          different shelf, close this, change the Inventory filter, and resume.
                          Products shipped by the brand are never set to 0 here.
                        </span>
                      </span>
                    </label>
                    {zeroRest && (
                      <div className="mt-4 border-t border-[var(--color-border)] pt-4">
                        {plan.changes.filter((c) => c.zeroed).length === 0 ? (
                          <p className="text-sm text-[var(--color-muted)]">
                            Nothing else in {scope.label} has stock on file, so nothing goes to 0.
                          </p>
                        ) : (
                          <>
                            <p className="label-caps text-[var(--color-muted)]">These go to 0</p>
                            <ul className="mt-2 space-y-1.5">
                              {plan.changes
                                .filter((c) => c.zeroed)
                                .map((c) => (
                                  <li key={c.productId} className="flex items-center gap-3 text-sm">
                                    <span className="min-w-0 flex-1 truncate">{c.name}</span>
                                    <span className="shrink-0 tabular-nums text-red-700 dark:text-red-400">
                                      {c.current} to 0
                                    </span>
                                  </li>
                                ))}
                            </ul>
                          </>
                        )}
                      </div>
                    )}
                  </Panel>
                )}
              </>
            )}
          </div>
        </div>

        {/* ── Footer: the thumb's end of the screen ── */}
        <div className="border-t border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6">
          <div className="mx-auto flex w-full max-w-2xl flex-wrap items-center gap-3">
            {phase === 'choose' && (
              <Button type="button" className="w-full" onClick={() => start(purpose)}>
                {saved[purpose] ? `Resume ${copy.title.toLowerCase()}` : `Start ${copy.title.toLowerCase()}`}
              </Button>
            )}

            {phase === 'scanning' && (
              <>
                <p className="min-w-0 flex-1 text-sm tabular-nums" aria-live="polite">
                  {totals.lines} {totals.lines === 1 ? 'product' : 'products'}, {totals.units}{' '}
                  {totals.units === 1 ? 'unit' : 'units'}
                </p>
                {lines.length > 0 &&
                  (confirmDiscard ? (
                    <Button type="button" size="sm" variant="danger" onClick={discard}>
                      Tap again to discard
                    </Button>
                  ) : (
                    <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmDiscard(true)}>
                      Discard
                    </Button>
                  ))}
                <Button
                  type="button"
                  size="sm"
                  disabled={lines.length === 0 || busy || unknown !== null || shelfAsk !== null}
                  onClick={() => void openReview()}
                >
                  {busy ? 'Reading stock…' : 'Review and save'}
                </Button>
              </>
            )}

            {phase === 'review' && plan && (
              <>
                <p className="min-w-0 flex-1 text-sm">
                  {plan.changes.length} {plan.changes.length === 1 ? 'change' : 'changes'} to save
                </p>
                <Button type="button" size="sm" variant="ghost" onClick={() => setPhase('scanning')}>
                  Keep scanning
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy || plan.rpcLines.length === 0}
                  onClick={() => void save()}
                >
                  {busy ? 'Saving…' : plan.changes.length === 0 ? 'Save, nothing changes' : 'Save'}
                </Button>
              </>
            )}
          </div>
        </div>

        {/* ── One code, two shelves: which one is being counted ── */}
        {phase === 'scanning' && shelfAsk && (
          <div className="absolute inset-0 z-10 flex items-end bg-black/50 sm:items-center sm:justify-center">
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="scan_shelf_title"
              data-ui="panel"
              className="w-full border border-[var(--color-border)] bg-[var(--color-surface)] p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:max-w-lg"
            >
              <p className="label-caps text-[var(--color-accent)]">Which shelf?</p>
              <h3 id="scan_shelf_title" className="display mt-1 text-xl">
                <span className="tabular-nums">{shelfAsk.code}</span> is on two products
              </h3>
              <p className="mt-1 text-sm text-[var(--color-muted)]">
                Not counted yet. Pick one and it counts as one; the rest of this {copy.title.toLowerCase()} counts this
                code the same way until you change it.
              </p>
              <div className="mt-4 grid gap-2">
                <Button
                  type="button"
                  className="h-auto min-h-14 justify-start whitespace-normal py-3 text-left"
                  onClick={() => chooseShelf('retail')}
                >
                  Retail shelf: {shelfAsk.retail.name}
                </Button>
                <Button
                  type="button"
                  variant="subtle"
                  className="h-auto min-h-14 justify-start whitespace-normal py-3 text-left"
                  onClick={() => chooseShelf('backbar')}
                >
                  Back bar: {shelfAsk.backbar.name}
                </Button>
              </div>
              <div className="mt-4 flex justify-end border-t border-[var(--color-border)] pt-4">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    showNotice(`Not counted: ${shelfAsk.code}.`)
                    setShelfAsk(null)
                  }}
                >
                  Not now
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* ── New barcode: a sheet from the bottom, where the thumb is ── */}
        {phase === 'scanning' && unknown && (
          <div className="absolute inset-0 z-10 flex items-end bg-black/50 sm:items-center sm:justify-center">
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="scan_unknown_title"
              data-ui="panel"
              className="max-h-[85dvh] w-full overflow-y-auto border border-[var(--color-border)] bg-[var(--color-surface)] p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:max-w-lg"
            >
              <p className="label-caps text-[var(--color-accent)]">New barcode</p>
              <h3 id="scan_unknown_title" className="display mt-1 text-xl">
                <span className="tabular-nums">{unknown.code}</span>, which product is this?
              </h3>
              <p className="mt-1 text-sm text-[var(--color-muted)]">
                Pick it once and the barcode is saved on that product, then it counts as one.
              </p>

              {sharing ? (
                <div className="mt-4 space-y-3">
                  <p className="text-sm">
                    {sharing.holder.name} on {shelfLabel(shelfSide(sharing.holder))} already has{' '}
                    <span className="tabular-nums">{unknown.code}</span>. Save it on {sharing.product.name}{' '}
                    ({shelfLabel(shelfSide(sharing.product))}) too? {sharing.holder.name} keeps it, and
                    a scan of this code will ask which shelf.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      disabled={assignBusy}
                      onClick={() => void assignBarcode(sharing.product, true)}
                    >
                      {assignBusy ? 'Saving…' : 'Save on both and count'}
                    </Button>
                    <Button type="button" size="sm" variant="subtle" onClick={() => finishUnknown(sharing.product)}>
                      Count without saving the code
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setSharing(null)}>
                      Pick another
                    </Button>
                  </div>
                </div>
              ) : replacing ? (
                <div className="mt-4 space-y-3">
                  <p className="text-sm">
                    {replacing.name} already has barcode{' '}
                    <span className="tabular-nums">{replacing.barcode}</span>. Replace it with{' '}
                    <span className="tabular-nums">{unknown.code}</span>?
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" size="sm" disabled={assignBusy} onClick={() => void assignBarcode(replacing)}>
                      {assignBusy ? 'Saving…' : 'Replace and count'}
                    </Button>
                    <Button type="button" size="sm" variant="subtle" onClick={() => finishUnknown(replacing)}>
                      Count without saving the code
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setReplacing(null)}>
                      Pick another
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="mt-4">
                  <ProductPicker
                    products={catalogue}
                    onPick={pickForUnknown}
                    label="Search by product name"
                    note={(p) => (p.barcode ? `Has barcode ${p.barcode}` : null)}
                  />
                </div>
              )}

              {assignError && (
                <div className="mt-3 space-y-2">
                  <p className="text-sm text-red-700 dark:text-red-400">{assignError}</p>
                  {picked && !replacing && !sharing && (
                    <Button
                      type="button"
                      size="sm"
                      variant="subtle"
                      className="h-auto min-h-11 whitespace-normal py-2 text-left sm:min-h-9"
                      onClick={() => finishUnknown(picked)}
                    >
                      Count {picked.name} without saving the code
                    </Button>
                  )}
                </div>
              )}
              {assignBusy && !replacing && !sharing && <p className="mt-3 text-sm text-[var(--color-muted)]">Saving…</p>}

              <div className="mt-5 flex flex-wrap gap-2 border-t border-[var(--color-border)] pt-4">
                <Button type="button" size="sm" variant="subtle" onClick={skipUnknown}>
                  Skip, not a product
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    </>
  )
}
