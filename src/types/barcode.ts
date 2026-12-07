/**
 * Barcode scanning — the shapes and the pure logic behind them.
 *
 * Deliberately React-free and DOM-free so the detector can be exercised
 * directly with a list of (key, timestamp) pairs. The whole feature turns on a
 * timing judgement, and a timing judgement you cannot run without a browser is
 * a timing judgement nobody checks.
 *
 * The hardware assumption: almost every USB/Bluetooth barcode scanner sold for
 * a counter is an HID keyboard. It has no driver, asks for no permission, and
 * simply *types* the digits it read and presses Enter. So "scanning" here is
 * not a device integration — it is telling a burst of machine keystrokes apart
 * from a person typing, which is what everything below does.
 */

// ── Timing ───────────────────────────────────────────────────
//
// A scanner emits its characters 5–20 ms apart; the slowest Bluetooth HID
// bridges we could find still land under 35 ms. A human touch-typist averages
// 120–160 ms between keys and their very fastest digraph bursts sit around
// 60–80 ms — and that is on familiar letter pairs, not the number row.
//
// 50 ms is the gap between those two populations. Every gap in the burst must
// be under it, INCLUDING the gap before the terminating Enter, so passing by
// accident would mean typing eight-plus digits at over 1,200 characters per
// minute and hitting Enter inside the same window.

/** No two characters of one scan may be further apart than this. */
export const SCAN_MAX_INTERKEY_MS = 50

/** Shortest real barcode is GTIN-8. Below this it is someone typing. */
export const SCAN_MIN_LENGTH = 8

/** Above this it is not a barcode; the buffer is dropped rather than grown. */
export const SCAN_MAX_LENGTH = 32

/** Whole burst, first character to Enter. Guards against a stalled scanner. */
export const SCAN_MAX_TOTAL_MS = 800

/** Keys a scanner may be configured to send instead of Enter. */
const TERMINATORS = new Set(['Enter', 'Tab', 'NumpadEnter'])

/** Held down, not typed — these must not break a burst in progress. */
const HARMLESS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'AltGraph', 'Dead'])

export interface ScanTiming {
  /** Characters in the burst. */
  length: number
  /** First character to terminator, in ms. */
  elapsedMs: number
  /** Largest gap between consecutive keystrokes, in ms. */
  maxGapMs: number
}

export interface DetectedScan {
  /** Exactly what the scanner typed, before any normalisation. */
  raw: string
  timing: ScanTiming
}

export interface ScanDetectorOptions {
  maxInterKeyMs?: number
  minLength?: number
  maxLength?: number
  maxTotalMs?: number
}

export interface ScanDetector {
  /**
   * Feed one keystroke. Returns a scan only on the keystroke that completes
   * one — every other call returns null, including the digits on the way.
   */
  feed(key: string, at: number): DetectedScan | null
  /** Characters currently buffered. Zero when nothing is in flight. */
  pending(): number
  reset(): void
}

/**
 * The state machine.
 *
 * A burst is a run of printable keys with no gap over the threshold, ended by
 * Enter or Tab. Anything slower simply starts a new burst from the key that was
 * too late, so ordinary typing rolls through here without ever accumulating
 * enough to look like a scan.
 */
export function createScanDetector(options: ScanDetectorOptions = {}): ScanDetector {
  const maxGap = options.maxInterKeyMs ?? SCAN_MAX_INTERKEY_MS
  const minLength = options.minLength ?? SCAN_MIN_LENGTH
  const maxLength = options.maxLength ?? SCAN_MAX_LENGTH
  const maxTotal = options.maxTotalMs ?? SCAN_MAX_TOTAL_MS

  let buffer = ''
  let firstAt = 0
  let lastAt = 0
  let widestGap = 0

  const clear = () => {
    buffer = ''
    firstAt = 0
    lastAt = 0
    widestGap = 0
  }

  return {
    feed(key, at) {
      if (HARMLESS.has(key)) return null

      if (TERMINATORS.has(key)) {
        const raw = buffer
        const elapsed = at - firstAt
        const closingGap = at - lastAt
        // Read before clearing — an earlier version cleared first and then
        // tested a zeroed widestGap, which made that half of the check pass
        // unconditionally.
        const observedGap = Math.max(widestGap, raw.length > 0 ? closingGap : 0)
        clear()

        if (raw.length < minLength || raw.length > maxLength) return null
        if (observedGap > maxGap) return null
        if (elapsed > maxTotal) return null

        return {
          raw,
          timing: { length: raw.length, elapsedMs: elapsed, maxGapMs: observedGap },
        }
      }

      // Anything else printable extends the burst; anything else at all
      // (Backspace, Escape, an arrow key) means a person is involved.
      if (key.length !== 1) {
        clear()
        return null
      }

      if (buffer.length === 0) {
        buffer = key
        firstAt = at
        lastAt = at
        widestGap = 0
        return null
      }

      const gap = at - lastAt
      if (gap > maxGap) {
        // Too slow to belong to what came before — this key starts a new burst.
        buffer = key
        firstAt = at
        lastAt = at
        widestGap = 0
        return null
      }

      buffer += key
      widestGap = Math.max(widestGap, gap)
      lastAt = at
      if (buffer.length > maxLength) clear()
      return null
    },
    pending: () => buffer.length,
    reset: clear,
  }
}

// ── GTIN arithmetic ──────────────────────────────────────────

/**
 * The digits of a product barcode, or null when there are none to have.
 *
 * Only the separators people and printers add are taken out: spaces (and the
 * tab or carriage return a scanner may bracket a code with) and hyphens. Any
 * other character means this is not a product barcode at all, and the answer
 * is null rather than whatever digits happen to be left. A Code 128 label like
 * Amazon's "X004NUSCIL" used to become "004" here and fill the field with a
 * number that was never on any bottle. `products.barcode` is `^[0-9]{8,14}$`
 * (040), so letters can never be one.
 *
 * Callers that need to tell "nothing typed" from "not a product barcode" use
 * `readBarcode` below.
 */
export function normalizeBarcode(raw: string | null | undefined): string | null {
  const stripped = (raw ?? '').replace(/[\s-]/g, '')
  if (stripped.length === 0) return null
  return /^[0-9]+$/.test(stripped) ? stripped : null
}

export type BarcodeReading =
  /** Nothing but separators, or nothing at all. */
  | { kind: 'empty' }
  /** Something other than digits: a shipping label, a QR, a typo. */
  | { kind: 'not_product'; text: string }
  | { kind: 'code'; code: string }

/** `normalizeBarcode`, keeping the reason when the answer is no. */
export function readBarcode(raw: string | null | undefined): BarcodeReading {
  const text = (raw ?? '').trim()
  if (text.replace(/[\s-]/g, '').length === 0) return { kind: 'empty' }
  const code = normalizeBarcode(text)
  return code ? { kind: 'code', code } : { kind: 'not_product', text }
}

/** The one sentence every scan surface shows for a code with letters in it. */
export function notProductBarcodeMessage(text: string): string {
  return `Read ${text}. That is not a product barcode (product barcodes are the 8 to 14 digit number on the bottle).`
}

/**
 * The mod-10 check digit for a GTIN body (the code without its last digit).
 *
 * Weights alternate 3,1,3,1… from the rightmost body digit, which is why this
 * walks the string backwards rather than indexing from the front — the weight
 * depends on distance from the check digit, not on length.
 */
export function gtinCheckDigit(body: string): number {
  let sum = 0
  for (let i = body.length - 1, weight = 3; i >= 0; i--, weight = weight === 3 ? 1 : 3) {
    sum += Number(body[i]) * weight
  }
  return (10 - (sum % 10)) % 10
}

/** True for a well-formed GTIN-8/12/13/14 whose check digit agrees. */
export function isValidGtin(code: string): boolean {
  if (!/^[0-9]+$/.test(code)) return false
  if (![8, 12, 13, 14].includes(code.length)) return false
  return gtinCheckDigit(code.slice(0, -1)) === Number(code[code.length - 1])
}

/**
 * UPC-E (8 digits) → the UPC-A (12 digits) it stands for.
 *
 * Small bottles carry UPC-E because there is no room for UPC-A, and it is not
 * a truncation — it is a zero-suppression whose rule is chosen by the last
 * digit of the body. Most scanners expand it in firmware, but not all do, and a
 * studio should not have to know which theirs is.
 *
 * Returns null if the input is not a plausible UPC-E.
 */
export function expandUpcE(code: string): string | null {
  if (!/^[01][0-9]{7}$/.test(code)) return null

  const ns = code[0]
  const [d1, d2, d3, d4, d5, d6] = code.slice(1, 7)
  const check = code[7]

  let body: string
  if (d6 === '0' || d6 === '1' || d6 === '2') {
    body = `${ns}${d1}${d2}${d6}0000${d3}${d4}${d5}`
  } else if (d6 === '3') {
    body = `${ns}${d1}${d2}${d3}00000${d4}${d5}`
  } else if (d6 === '4') {
    body = `${ns}${d1}${d2}${d3}${d4}00000${d5}`
  } else {
    body = `${ns}${d1}${d2}${d3}${d4}${d5}0000${d6}`
  }

  // The compressed and expanded forms share a check digit; if they disagree
  // this was never a UPC-E.
  if (gtinCheckDigit(body) !== Number(check)) return null
  return `${body}${check}`
}

/**
 * Every rendering of the same GTIN that a scanner might hand us.
 *
 * GS1 defines a shorter GTIN as the longer one with leading zeros, so a
 * scanner set to UPC-A and one set to EAN-13 report the same product with a
 * digit's difference in length. Looking up only what was typed would make the
 * till's behaviour depend on a menu setting inside the scanner.
 */
export function barcodeVariants(raw: string): string[] {
  const digits = normalizeBarcode(raw)
  if (!digits) return []

  const out = new Set<string>([digits])
  const core = digits.replace(/^0+/, '')
  if (core.length > 0) {
    for (const width of [8, 12, 13, 14]) {
      if (core.length <= width) out.add(core.padStart(width, '0'))
    }
  }

  if (digits.length === 8) {
    const upcA = expandUpcE(digits)
    if (upcA) {
      out.add(upcA)
      out.add(`0${upcA}`)
    }
  }

  return [...out]
}

// ── Resolving a scan against the shelf ───────────────────────

/** The columns any surface needs to decide what a scan means. */
export type ScannableProduct = {
  id: number
  name: string
  barcode: string | null
  sku: string | null
  price_cents: number
  stock_qty: number
  unit: string
  is_active: boolean
  is_retail: boolean
  external_url: string | null
}

export type ScanResolution =
  /** Nothing on file carries that code. */
  | { kind: 'unknown'; code: string }
  /** Found, but it is back-bar or archived — not something a client buys. */
  | { kind: 'not_for_sale'; code: string; product: ScannableProduct }
  /** Found, but the studio has not set its price, so the till refuses it. */
  | { kind: 'unpriced'; code: string; product: ScannableProduct }
  /** Found and priced, but there is none on the shelf. */
  | { kind: 'out_of_stock'; code: string; product: ScannableProduct }
  | { kind: 'match'; code: string; product: ScannableProduct }

/** First product whose barcode is the same GTIN as `code`. */
export function matchProductByBarcode<T extends { barcode?: string | null }>(
  code: string,
  products: readonly T[]
): T | null {
  const wanted = new Set(barcodeVariants(code))
  if (wanted.size === 0) return null
  for (const p of products) {
    if (!p.barcode) continue
    if (barcodeVariants(p.barcode).some((v) => wanted.has(v))) return p
  }
  return null
}

/** Every product whose barcode is the same GTIN as `code`, in list order. */
export function matchProductsByBarcode<T extends { barcode?: string | null }>(
  code: string,
  products: readonly T[]
): T[] {
  const wanted = new Set(barcodeVariants(code))
  if (wanted.size === 0) return []
  return products.filter(
    (p) => !!p.barcode && barcodeVariants(p.barcode).some((v) => wanted.has(v))
  )
}

// ── One code, two shelves (097) ──────────────────────────────
//
// The same bottle can be on the books twice: the retail row a client buys and
// the back-bar row used in the room. Since 097 they may share the barcode, so
// a scan can match two rows. The database allows at most one row per side
// (`products_barcode_side_key` on (barcode, is_retail)), which is what lets
// every helper below assume "at most one of each".

/** Which side of the 097 rule a row is on. A row that is both is retail. */
export type ShelfSide = 'retail' | 'backbar'

export function shelfSide(p: { is_retail: boolean }): ShelfSide {
  return p.is_retail ? 'retail' : 'backbar'
}

/** "the retail shelf" / "the back bar", for sentences. */
export function shelfLabel(side: ShelfSide): string {
  return side === 'retail' ? 'the retail shelf' : 'the back bar'
}

export type ShelfMatch<T> =
  | { kind: 'none' }
  | { kind: 'one'; product: T }
  /** One on each side and nothing says which: ask. */
  | { kind: 'choose'; retail: T; backbar: T }

/**
 * What a scan on a counting surface lands on.
 *
 * `prefer` is the side already chosen (remembered for this code, or implied by
 * the Inventory filter). With it, a two-row match resolves to that side; without
 * it, the caller asks. More than one row on a side cannot happen under 097's
 * index, but if it did the first in list order wins, as before.
 */
export function pickShelfMatch<T extends { is_retail: boolean }>(
  matches: readonly T[],
  prefer: ShelfSide | null = null
): ShelfMatch<T> {
  if (matches.length === 0) return { kind: 'none' }
  const retail = matches.find((p) => p.is_retail)
  const backbar = matches.find((p) => !p.is_retail)
  if (!retail || !backbar) return { kind: 'one', product: (retail ?? backbar)! }
  if (prefer === 'retail') return { kind: 'one', product: retail }
  if (prefer === 'backbar') return { kind: 'one', product: backbar }
  return { kind: 'choose', retail, backbar }
}

/**
 * Who already holds a code, split by whether they block `target` from having it.
 *
 * `blocking` is a holder on the same side as the target: saving would break
 * 097's rule (or, for a zero-padded variant the index cannot see, make a scan
 * ambiguous on that side). `sharing` is a holder on the other side, which is
 * allowed and keeps its code.
 */
export function splitHolders<T extends { id: number; is_retail: boolean }>(
  holders: readonly T[],
  target: { id: number; is_retail: boolean }
): { blocking: T | null; sharing: T | null } {
  const others = holders.filter((h) => h.id !== target.id)
  return {
    blocking: others.find((h) => h.is_retail === target.is_retail) ?? null,
    sharing: others.find((h) => h.is_retail !== target.is_retail) ?? null,
  }
}

/**
 * The name a retail row and its back-bar twin have in common: a trailing
 * "(back bar)" dropped, whitespace collapsed, case folded.
 */
export function baseProductName(name: string): string {
  return name
    .replace(/\s*\(\s*back[\s-]*bar\s*\)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/**
 * The same bottle on the other side, if it has a barcode this one could reuse.
 *
 * Only offered when this product has no code yet: replacing a code is a
 * deliberate act, not a one-tap suggestion.
 */
export function findCounterpartWithBarcode<
  T extends { id: number; name: string; is_retail: boolean; barcode: string | null },
>(
  product: { id: number; name: string; is_retail: boolean; barcode: string | null },
  candidates: readonly T[]
): T | null {
  if (product.barcode) return null
  const base = baseProductName(product.name)
  if (!base) return null
  return (
    candidates.find(
      (c) =>
        c.id !== product.id &&
        c.is_retail !== product.is_retail &&
        !!c.barcode &&
        baseProductName(c.name) === base
    ) ?? null
  )
}

/**
 * What a scan means at the counter.
 *
 * The order matters and is not arbitrary: a product with no price and no stock
 * should say "price it", because that is the thing standing between the studio
 * and selling it. Out of stock is answerable at the till — the brand's own
 * store will ship it — and an unpriced product is not.
 */
export function resolveScan(
  code: string,
  products: readonly ScannableProduct[]
): ScanResolution {
  // Since 097 a code can be on a retail row and its back-bar twin. The till
  // sells the retail one, so that is the row a scan means here.
  const matches = matchProductsByBarcode(code, products)
  const product = matches.find((p) => p.is_retail) ?? matches[0]
  if (!product) return { kind: 'unknown', code }
  if (!product.is_active || !product.is_retail) return { kind: 'not_for_sale', code, product }
  if (product.price_cents <= 0) return { kind: 'unpriced', code, product }
  if (product.stock_qty <= 0) return { kind: 'out_of_stock', code, product }
  return { kind: 'match', code, product }
}
