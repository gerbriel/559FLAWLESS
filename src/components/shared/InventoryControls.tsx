'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Search } from 'lucide-react'
import { toast } from 'sonner'
import { createClient } from '@/lib/supabase/client'
import { cn } from '@/lib/utils'
import { FilterPills, Stepper, type PillOption } from '@/components/ui/dashboard-client'
import { Select } from '@/components/ui/field'
import {
  inventoryHref,
  NO_LINE,
  SORT_DEFAULT_DIR,
  type InventoryView,
  type SortKey,
} from '@/lib/inventory-view'

/**
 * The two parts of the inventory list that need a handler.
 *
 * The page itself stays a Server Component: it holds the catalogue, the role
 * gates and the cost column, and only these two pieces cross into the browser.
 * That is deliberate rather than tidy — turning the whole list into a client
 * component would serialise every product's `cost_cents` into the page for
 * anyone on staff, and wholesale cost is the managers' business.
 */

/** How long a burst of taps is given to settle before it is written. */
const SETTLE_MS = 900

/**
 * The search box, live. Results follow the typing (a short pause, then the URL
 * is replaced, so the search still survives a refresh and can be sent to
 * someone) and the list is brought up under the pinned filters, so on a phone
 * nobody types blind and then scrolls to find out what matched. Enter still
 * submits at once. It is a GET form with the rest of the view in hidden fields,
 * so it also works before React has loaded.
 */
export function InventorySearch({ view, className }: { view: InventoryView; className?: string }) {
  const router = useRouter()
  const [value, setValue] = React.useState(view.q)
  // What this box has sent, so a URL catching up with the typing is not
  // mistaken for someone else changing the search (Clear the filters, Back).
  const [sent, setSent] = React.useState<string[]>([view.q])
  const [seen, setSeen] = React.useState(view.q)
  if (view.q !== seen) {
    setSeen(view.q)
    if (!sent.includes(view.q)) setValue(view.q)
  }
  const timer = React.useRef<number | null>(null)
  React.useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    },
    []
  )

  function go(next: string) {
    const q = next.trim()
    setSent((cur) => [...cur.slice(-20), q])
    router.replace(inventoryHref(view, { q }), { scroll: false })
    // Bring the list up to just under the pinned bars, but only when it is
    // further down than that: no jumping about while the results are in view.
    const list = document.getElementById('stock-list')
    if (list && list.getBoundingClientRect().top > window.innerHeight * 0.45) {
      list.scrollIntoView({ block: 'start', behavior: 'smooth' })
    }
  }

  return (
    <form
      method="get"
      action="/dashboard/inventory"
      className={className}
      onSubmit={(e) => {
        e.preventDefault()
        if (timer.current !== null) window.clearTimeout(timer.current)
        go(value)
      }}
    >
      <input type="hidden" name="filter" value={view.filter} />
      <input type="hidden" name="category" value={view.category} />
      <input type="hidden" name="brand" value={view.brand} />
      <input type="hidden" name="line" value={view.line} />
      <input type="hidden" name="sort" value={view.sort} />
      <input type="hidden" name="dir" value={view.dir} />
      <label className="relative block">
        <span className="sr-only">Search by product name or brand</span>
        <Search
          className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--color-muted)]"
          strokeWidth={1.5}
          aria-hidden
        />
        <input
          type="search"
          name="q"
          data-ui="input"
          autoComplete="off"
          enterKeyHint="search"
          placeholder="Search by product name or brand"
          value={value}
          onChange={(e) => {
            const next = e.target.value
            setValue(next)
            if (timer.current !== null) window.clearTimeout(timer.current)
            timer.current = window.setTimeout(() => go(next), 250)
          }}
          className="min-h-11 w-full border border-[var(--color-border)] bg-[var(--color-surface)] py-2.5 pl-10 pr-3 text-base outline-none placeholder:text-[var(--color-muted)] focus:border-[var(--color-accent)] max-lg:min-h-10 max-lg:py-1.5 sm:text-sm"
        />
      </label>
    </form>
  )
}

/**
 * The filter row, as links in all but name.
 *
 * A filtered list that lives in the URL survives a refresh, can be sent to
 * someone, and is what the barcode scanner already navigates to when the code
 * it read is outside the current view.
 */
export function InventoryFilterPills({
  options,
  view,
  className,
}: {
  options: PillOption[]
  /** The whole list state, so changing the pill keeps the search, the category,
   *  the brand and the sort someone already chose. */
  view: InventoryView
  className?: string
}) {
  const router = useRouter()

  return (
    <FilterPills
      label="Filter stock"
      options={options}
      value={view.filter}
      onChange={(next) => router.push(inventoryHref(view, { filter: next }))}
      // The kit sizes its pills for a mouse. On a phone they get the same 44px
      // the shared Button gives itself.
      // On a phone they sit in the slim pinned row under the section bar, so
      // they are sized to its label: small text, 36px tall, no wrapping.
      className={cn(
        'lg:[&>button]:min-h-9 max-lg:[&>button]:min-h-9 max-lg:[&>button]:shrink-0 max-lg:[&>button]:whitespace-nowrap max-lg:[&>button]:px-3 max-lg:[&>button]:text-sm',
        className
      )}
    />
  )
}

/**
 * Category, brand and product line, as three dropdowns.
 *
 * Dropdowns rather than another row of pills: there are a dozen categories and
 * however many brands the studio stocks, and a pill row that wraps to three
 * lines stops being a way to scan the options. The stock filter stays pills
 * because it is four fixed choices with counts on them.
 *
 * Each option carries its own count so an empty category reads as empty before
 * it is chosen, rather than after.
 */
export function InventoryScope({
  view,
  categories,
  brands,
  lines,
  noLineCount,
  sorts,
  className,
}: {
  view: InventoryView
  categories: { slug: string; name: string; count: number }[]
  brands: { slug: string; name: string; count: number }[]
  /** The product lines in use. A line is free text, so its name is its value. */
  lines: { name: string; count: number }[]
  /** Products with no line set, within the other filters. */
  noLineCount: number
  /** Sort choices for narrow screens, where the sortable column headings are
   *  not rendered at all. Hidden from xl up, where the headings do this job. */
  sorts: { key: SortKey; label: string }[]
  className?: string
}) {
  const router = useRouter()
  const label = (name: string, count: number) => `${name} (${count})`

  return (
    <div className={cn('flex flex-wrap items-center gap-2.5', className)}>
      <label className="min-w-0">
        <span className="sr-only">Filter by category</span>
        <Select
          className="w-auto min-w-44 max-lg:min-h-9 max-lg:min-w-0 max-lg:py-1 max-lg:pl-3"
          value={view.category}
          onChange={(e) => router.push(inventoryHref(view, { category: e.target.value }))}
        >
          <option value="">All categories</option>
          {categories.map((c) => (
            <option key={c.slug} value={c.slug}>
              {label(c.name, c.count)}
            </option>
          ))}
        </Select>
      </label>

      <label className="min-w-0">
        <span className="sr-only">Filter by brand</span>
        <Select
          className="w-auto min-w-40 max-lg:min-h-9 max-lg:min-w-0 max-lg:py-1 max-lg:pl-3"
          value={view.brand}
          onChange={(e) => router.push(inventoryHref(view, { brand: e.target.value }))}
        >
          <option value="">All brands</option>
          {brands.map((b) => (
            <option key={b.slug} value={b.slug}>
              {label(b.name, b.count)}
            </option>
          ))}
        </Select>
      </label>

      <label className="min-w-0">
        <span className="sr-only">Filter by product line</span>
        <Select
          className="w-auto min-w-40 max-lg:min-h-9 max-lg:min-w-0 max-lg:py-1 max-lg:pl-3"
          value={view.line}
          onChange={(e) => router.push(inventoryHref(view, { line: e.target.value }))}
        >
          <option value="">All lines</option>
          {lines.map((l) => (
            <option key={l.name} value={l.name}>
              {label(l.name, l.count)}
            </option>
          ))}
          <option value={NO_LINE}>{label('No line set', noLineCount)}</option>
        </Select>
      </label>

      <label className="min-w-0 xl:hidden">
        <span className="sr-only">Sort by</span>
        <Select
          className="w-auto min-w-36 max-lg:min-h-9 max-lg:min-w-0 max-lg:py-1 max-lg:pl-3"
          value={view.sort}
          onChange={(e) => {
            const sort = e.target.value as SortKey
            // A column picked from here starts at its own natural direction,
            // exactly as it would if its heading had been clicked.
            router.push(inventoryHref(view, { sort, dir: SORT_DEFAULT_DIR[sort] }))
          }}
        >
          {sorts.map((s) => (
            <option key={s.key} value={s.key}>
              Sort: {s.label}
            </option>
          ))}
        </Select>
      </label>
    </div>
  )
}

/**
 * Minus, the count, plus — on the row, where the bottle is.
 *
 * Every change goes through `adjust_stock`, the same RPC the product editor
 * uses: it moves the balance and writes the log row in one statement so the two
 * can never drift, and it tells the managers afterwards. There is no approval
 * step to bypass — migration 021 retired the queue for stock on the grounds
 * that whoever is holding the bottle is the person who knows the number, and
 * 032 kept it retired when stock moved to `product_stock`.
 *
 * Taps are gathered and written once. Tapping plus four times is one delivery,
 * not four; sending it as four calls would be four log rows and four
 * notifications for a single act of counting.
 */
export function StockStepper({
  productId,
  productName,
  unit,
  quantity,
  canCount,
}: {
  productId: number
  productName: string
  unit: string
  quantity: number
  /** False leaves the number readable and the buttons dead. */
  canCount: boolean
}) {
  const router = useRouter()
  const [value, setValue] = React.useState(quantity)
  const pending = React.useRef(0)
  const timer = React.useRef<number | null>(null)

  // A refresh brings the authoritative count back from the database. Take it,
  // unless taps of ours are still waiting to be written — those are newer.
  React.useEffect(() => {
    if (pending.current === 0) setValue(quantity)
  }, [quantity])

  const flush = React.useCallback(async () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }

    const delta = pending.current
    pending.current = 0
    if (delta === 0) return

    // A tap on this row is a recount, which is exactly what count_correction
    // means. A delivery or a breakage wants the reason picker in the editor.
    const { data, error } = await createClient().rpc('adjust_stock', {
      p_product_id: productId,
      p_change: delta,
      p_reason: 'count_correction',
      p_note: 'Counted on the inventory list',
    })

    if (error) {
      setValue(quantity)
      toast.error(error.message || `Could not change the count for ${productName}.`)
    } else {
      toast.success(`${productName} is now ${data} ${unit}.`)
    }

    router.refresh()
  }, [productId, productName, quantity, unit, router])

  // Walking away is not a reason to lose a count, so a pending change is
  // written on the way out too. It returns immediately when nothing is owed.
  const latestFlush = React.useRef(flush)
  React.useEffect(() => {
    latestFlush.current = flush
  }, [flush])
  React.useEffect(
    () => () => {
      void latestFlush.current()
    },
    []
  )

  function handleChange(next: number) {
    const delta = next - value
    if (delta === 0) return

    pending.current += delta
    setValue(next)

    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      void flush()
    }, SETTLE_MS)
  }

  return (
    <div
      // Leaving the control is a firmer "done" than the timer, so it writes at
      // once rather than making someone wait for a toast they have earned.
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) void flush()
      }}
      // 44px under a thumb, the kit's 36px under a cursor — the same pair of
      // sizes the shared Button uses.
      className="[&_button]:h-11 [&_button]:w-11 [&_input]:h-11 sm:[&_button]:h-9 sm:[&_button]:w-9 sm:[&_input]:h-9"
    >
      <Stepper
        value={value}
        onChange={handleChange}
        min={0}
        disabled={!canCount}
        label={`${productName} on hand, in ${unit}`}
      />
    </div>
  )
}
