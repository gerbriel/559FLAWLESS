'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { Check, Minus, Plus, Search, Trash2 } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { Button } from '@/components/ui/button'
import { formatMoney } from '@/lib/utils'
import { searchScore } from '@/lib/fuzzy-search'

export interface ItemizeOption {
  /** `p:<id>` or `s:<id>` — one picker for both. */
  key: string
  name: string
  price_cents: number
  kind: 'product' | 'service'
  /** Products only: what is on the shelf right now. */
  stock?: number
}

interface Pick {
  option: ItemizeOption
  qty: number
}

/**
 * Put products and services against a custom amount after it was paid.
 *
 * The total never moves — the client paid what they paid. What is assigned
 * comes off the open amount, and anything beyond it is recorded as discount by
 * `itemize_order()` (076), which also prices every line from the catalogue and
 * takes products off the shelf. The prices shown here are the preview; the
 * database's are the ones written.
 */
export function ItemizeOrder({
  orderId,
  openCents,
  options,
}: {
  orderId: number
  openCents: number
  options: ItemizeOption[]
}) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')
  const [picks, setPicks] = useState<Pick[]>([])

  // Type to narrow, tick as many as apply. The search forgives punctuation
  // and typos (fuzzy-search), exact matches first; with nothing typed the
  // whole list is there to scroll, services first since a typed-in amount is
  // most often a treatment.
  const results = useMemo(() => {
    const scored = options
      .map((o) => ({ o, score: searchScore(query, [o.name]) }))
      .filter((x) => x.score > 0)
    scored.sort((x, y) => y.score - x.score)
    const list = scored.map((x) => x.o)
    return {
      services: list.filter((o) => o.kind === 'service'),
      products: list.filter((o) => o.kind === 'product'),
    }
  }, [options, query])
  const picked = (key: string) => picks.some((p) => p.option.key === key)

  function toggle(option: ItemizeOption) {
    setPicks((cur) =>
      cur.some((p) => p.option.key === option.key)
        ? cur.filter((p) => p.option.key !== option.key)
        : [...cur, { option, qty: 1 }]
    )
  }

  const assigned = picks.reduce((s, p) => s + p.option.price_cents * p.qty, 0)
  const left = openCents - assigned

  function add(key: string) {
    const option = options.find((o) => o.key === key)
    if (!option) return
    setPicks((cur) =>
      cur.some((p) => p.option.key === key)
        ? cur.map((p) => (p.option.key === key ? { ...p, qty: p.qty + 1 } : p))
        : [...cur, { option, qty: 1 }]
    )
  }

  function setQty(key: string, qty: number) {
    setPicks((cur) =>
      qty <= 0 ? cur.filter((p) => p.option.key !== key) : cur.map((p) => (p.option.key === key ? { ...p, qty } : p))
    )
  }

  async function save() {
    if (picks.length === 0) return
    setBusy(true)
    const { data, error } = await createClient().rpc('itemize_order', {
      p_order: orderId,
      p_lines: picks.map((p) => {
        const id = Number(p.option.key.slice(2))
        return p.option.kind === 'product' ? { product_id: id, qty: p.qty } : { service_id: id, qty: p.qty }
      }),
    })
    setBusy(false)

    if (error) {
      toast.error(error.message || 'Could not assign those items.')
      return
    }

    const result = data as { assigned_cents: number; unassigned_cents: number; over_cents: number } | null
    toast.success(
      result && result.over_cents > 0
        ? `Assigned. ${formatMoney(result.over_cents)} over what was paid is recorded as discount.`
        : result && result.unassigned_cents > 0
          ? `Assigned. ${formatMoney(result.unassigned_cents)} still unassigned.`
          : 'Assigned. Nothing left to itemise.'
    )
    setPicks([])
    setOpen(false)
    router.refresh()
  }

  if (!open) {
    return (
      <Button size="sm" variant="subtle" onClick={() => setOpen(true)}>
        Assign items
      </Button>
    )
  }

  return (
    <div className="mt-3 w-full border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
      <label className="relative block">
        <span className="label-caps mb-2 block text-[var(--color-muted)]">
          Search products and services, tick all that apply
        </span>
        <Search
          className="pointer-events-none absolute bottom-3.5 left-3.5 h-4 w-4 text-[var(--color-muted)]"
          strokeWidth={1.5}
          aria-hidden
        />
        <input
          id={`itemize_${orderId}`}
          type="search"
          data-ui="input"
          autoComplete="off"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Type a name, e.g. facial or pumpkin"
          className="min-h-11 w-full border border-[var(--color-border)] bg-[var(--color-surface)] py-2.5 pl-10 pr-3 text-base outline-none placeholder:text-[var(--color-muted)] focus:border-[var(--color-accent)] sm:text-sm"
        />
      </label>

      <div
        role="group"
        aria-label="Products and services"
        className="mt-2 max-h-64 overflow-y-auto border border-[var(--color-border)]"
      >
        {results.services.length === 0 && results.products.length === 0 ? (
          <p className="p-3 text-sm text-[var(--color-muted)]">Nothing matches that.</p>
        ) : (
          (
            [
              ['Services', results.services],
              ['Products', results.products],
            ] as const
          ).map(([heading, list]) =>
            list.length === 0 ? null : (
              <div key={heading}>
                <p className="label-caps sticky top-0 bg-[var(--color-linen)] px-3 py-1.5 text-[var(--color-muted)] dark:bg-[var(--color-background)]">
                  {heading}
                </p>
                <ul>
                  {list.map((o) => {
                    const on = picked(o.key)
                    const none = o.kind === 'product' && (o.stock ?? 0) <= 0
                    return (
                      <li key={o.key}>
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={on}
                          disabled={none && !on}
                          onClick={() => toggle(o)}
                          className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left text-sm transition-colors hover:bg-[var(--color-clay-soft)] disabled:opacity-50 disabled:hover:bg-transparent dark:hover:bg-[var(--color-background)]"
                        >
                          <span
                            aria-hidden
                            className={`flex h-5 w-5 shrink-0 items-center justify-center border ${
                              on
                                ? 'border-[var(--color-foreground)] bg-[var(--color-foreground)] text-[var(--color-background)]'
                                : 'border-[var(--color-border)]'
                            }`}
                          >
                            {on && <Check className="h-3.5 w-3.5" strokeWidth={2.5} />}
                          </span>
                          <span className="min-w-0 flex-1">
                            {o.name}
                            {none && (
                              <span className="ml-2 text-xs text-[var(--color-muted)]">none on the shelf</span>
                            )}
                          </span>
                          <span className="shrink-0 tabular-nums text-[var(--color-muted)]">
                            {formatMoney(o.price_cents)}
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </div>
            )
          )
        )}
      </div>

      {picks.length > 0 && (
        <p className="label-caps mt-4 text-[var(--color-muted)]">
          Assigning {picks.length} {picks.length === 1 ? 'item' : 'items'}
        </p>
      )}
      {picks.length > 0 && (
        <ul className="mt-2 space-y-2">
          {picks.map((p) => (
            <li key={p.option.key} className="flex items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate">{p.option.name}</span>
              <button
                type="button"
                onClick={() => setQty(p.option.key, p.qty - 1)}
                className="flex h-7 w-7 items-center justify-center border border-[var(--color-border)]"
                aria-label={`One fewer ${p.option.name}`}
              >
                <Minus className="h-3 w-3" strokeWidth={2} />
              </button>
              <span className="w-6 text-center tabular-nums">{p.qty}</span>
              <button
                type="button"
                onClick={() => add(p.option.key)}
                className="flex h-7 w-7 items-center justify-center border border-[var(--color-border)]"
                aria-label={`One more ${p.option.name}`}
              >
                <Plus className="h-3 w-3" strokeWidth={2} />
              </button>
              <span className="w-20 text-right tabular-nums">{formatMoney(p.option.price_cents * p.qty)}</span>
              <button
                type="button"
                onClick={() => setQty(p.option.key, 0)}
                className="flex h-7 w-7 items-center justify-center text-[var(--color-muted)] hover:text-red-700"
                aria-label={`Remove ${p.option.name}`}
              >
                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            </li>
          ))}
        </ul>
      )}

      <dl className="mt-4 space-y-1 border-t border-[var(--color-border)] pt-3 text-sm">
        <div className="flex justify-between">
          <dt className="text-[var(--color-muted)]">Unassigned</dt>
          <dd className="tabular-nums">{formatMoney(openCents)}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-[var(--color-muted)]">Assigning</dt>
          <dd className="tabular-nums">{formatMoney(assigned)}</dd>
        </div>
        <div className="flex justify-between">
          <dt>{left >= 0 ? 'Left unassigned' : 'Over what was paid'}</dt>
          <dd className={`tabular-nums ${left < 0 ? 'text-amber-700 dark:text-amber-400' : ''}`}>
            {formatMoney(Math.abs(left))}
          </dd>
        </div>
      </dl>
      {left < 0 && (
        <p className="mt-2 text-xs text-[var(--color-muted)]">
          The total stays what was paid; the difference is recorded as a discount on this order.
        </p>
      )}

      <div className="mt-4 flex gap-2">
        <Button size="sm" onClick={save} disabled={busy || picks.length === 0}>
          {busy ? 'Saving…' : 'Assign'}
        </Button>
        <Button
          size="sm"
          variant="subtle"
          onClick={() => {
            setPicks([])
            setOpen(false)
          }}
        >
          Cancel
        </Button>
      </div>
    </div>
  )
}
