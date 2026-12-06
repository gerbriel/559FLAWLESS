/**
 * Scan to count: the tally and what saving it would do.
 *
 * React-free and DOM-free so the arithmetic that decides a shelf's new number
 * can be run without a phone (scripts/scan-count.test.ts). The component in
 * src/components/shared/ScanCountSession.tsx is the only caller.
 *
 * Two purposes, one tally:
 *
 *   count     "Set the shelf to what I scan." Each line's change is
 *             scanned minus what is on file, written as 'count_correction'.
 *   delivery  "Add what I scan." Each line's change is +scanned, written as
 *             'received'.
 *
 * Quantities are whole bottles. stock_qty is numeric in the database, so a
 * shelf that somehow holds 2.5 is set to exactly what was scanned: the change
 * is whatever closes the gap, and the result is a whole number again.
 */

export type ScanPurpose = 'count' | 'delivery'

export const SCAN_PURPOSES: readonly ScanPurpose[] = ['count', 'delivery']

export interface TallyLine {
  productId: number
  /** Kept with the line so a resumed session can still name it. */
  name: string
  /** Whole bottles, never negative. */
  qty: number
  /** When it was last touched; the list shows the latest first. */
  at: number
}

export interface StoredSession {
  v: 1
  purpose: ScanPurpose
  startedAt: number
  lines: TallyLine[]
}

/** A whole, non-negative number of bottles. */
export function wholeQty(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.floor(n))
}

/** One more of this product (or `n` more), moved to the top. */
export function bumpLine(
  lines: readonly TallyLine[],
  product: { id: number; name: string },
  at: number,
  n = 1
): TallyLine[] {
  const add = wholeQty(n)
  const existing = lines.find((l) => l.productId === product.id)
  const rest = lines.filter((l) => l.productId !== product.id)
  const qty = (existing?.qty ?? 0) + add
  return [{ productId: product.id, name: product.name, qty, at }, ...rest]
}

/** Correct a miscount. Stays where it is in the list. */
export function setLineQty(lines: readonly TallyLine[], productId: number, qty: number): TallyLine[] {
  return lines.map((l) => (l.productId === productId ? { ...l, qty: wholeQty(qty) } : l))
}

export function removeLine(lines: readonly TallyLine[], productId: number): TallyLine[] {
  return lines.filter((l) => l.productId !== productId)
}

export function tallyTotals(lines: readonly TallyLine[]): { lines: number; units: number } {
  return { lines: lines.length, units: lines.reduce((sum, l) => sum + l.qty, 0) }
}

// ── Storage ──────────────────────────────────────────────────

export const PURPOSE_STORAGE_KEY = 'flawless:scan-count:purpose'

export function sessionStorageKey(userId: string, purpose: ScanPurpose): string {
  return `flawless:scan-count:v1:${userId}:${purpose}`
}

export function isScanPurpose(value: unknown): value is ScanPurpose {
  return value === 'count' || value === 'delivery'
}

/** A stored session, or null for anything that is not one. Never throws. */
export function parseStoredSession(raw: string | null, purpose: ScanPurpose): StoredSession | null {
  if (!raw) return null
  try {
    const data = JSON.parse(raw) as Partial<StoredSession> | null
    if (!data || data.v !== 1 || data.purpose !== purpose || !Array.isArray(data.lines)) return null
    const seen = new Set<number>()
    const lines: TallyLine[] = []
    for (const l of data.lines) {
      if (!l || typeof l !== 'object') continue
      const productId = Number((l as TallyLine).productId)
      if (!Number.isSafeInteger(productId) || productId <= 0 || seen.has(productId)) continue
      seen.add(productId)
      lines.push({
        productId,
        name: String((l as TallyLine).name ?? `Product ${productId}`),
        qty: wholeQty(Number((l as TallyLine).qty)),
        at: Number((l as TallyLine).at) || 0,
      })
    }
    if (lines.length === 0) return null
    return {
      v: 1,
      purpose,
      startedAt: Number(data.startedAt) || 0,
      lines,
    }
  } catch {
    return null
  }
}

// ── Saving ───────────────────────────────────────────────────

export interface PlannedChange {
  productId: number
  name: string
  /** On file when the review was opened. */
  current: number
  /** What the tally says: the shelf (count) or what arrived (delivery). */
  scanned: number
  change: number
  /** True for a product that was not scanned and is being set to zero. */
  zeroed: boolean
}

export interface SavePlan {
  /** Every line that will write a log row, scanned first, then zeroed. */
  changes: PlannedChange[]
  /** Counted lines that already match the shelf; nothing to write. */
  unchanged: PlannedChange[]
  /** What goes to apply_stock_count. */
  rpcLines: { product_id: number; change: number }[]
}

/**
 * What saving would write.
 *
 * `current` is read fresh when the review opens, not taken from the page that
 * was loaded before the count began: a sale in the meantime would otherwise
 * be undone by the count.
 *
 * `zeroScope` is the list of products the user asked to set to zero if they
 * were not scanned (count only). Null when the box is not ticked.
 */
export function planSave(
  purpose: ScanPurpose,
  lines: readonly TallyLine[],
  current: ReadonlyMap<number, number>,
  zeroScope: readonly { id: number; name: string }[] | null
): SavePlan {
  const changes: PlannedChange[] = []
  const unchanged: PlannedChange[] = []

  for (const line of lines) {
    const onFile = current.get(line.productId) ?? 0
    const scanned = wholeQty(line.qty)
    const change = purpose === 'count' ? roundQty(scanned - onFile) : scanned
    const planned = { productId: line.productId, name: line.name, current: onFile, scanned, change, zeroed: false }
    if (change === 0) unchanged.push(planned)
    else changes.push(planned)
  }

  if (purpose === 'count' && zeroScope) {
    const counted = new Set(lines.map((l) => l.productId))
    for (const p of zeroScope) {
      if (counted.has(p.id)) continue
      const onFile = current.get(p.id)
      if (onFile === undefined || onFile === 0) continue
      changes.push({ productId: p.id, name: p.name, current: onFile, scanned: 0, change: roundQty(-onFile), zeroed: true })
    }
  }

  // A count sends its matching lines too, so the managers' summary can say
  // "14 products, 3 changed"; the database writes nothing for a zero change.
  // A delivery line of zero arrived as nothing, and is not a product received.
  const rpcLines = [
    ...changes.map((c) => ({ product_id: c.productId, change: c.change })),
    ...(purpose === 'count' ? unchanged.map((c) => ({ product_id: c.productId, change: 0 })) : []),
  ]

  return { changes, unchanged, rpcLines }
}

/** numeric(…, 2) in the database; keep float noise out of the change. */
function roundQty(n: number): number {
  return Math.round(n * 100) / 100
}

/** The note on every log row this save writes. */
export function saveNote(purpose: ScanPurpose, dateKey: string): string {
  return purpose === 'count' ? `Scan count ${dateKey}` : `Delivery scan ${dateKey}`
}

/** Plain-language signed number: "+2", "-1", "0". */
export function signed(n: number): string {
  return n > 0 ? `+${n}` : String(n)
}
