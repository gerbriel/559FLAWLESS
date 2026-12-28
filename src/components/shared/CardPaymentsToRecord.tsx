'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { ChevronDown, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/dashboard'
import { cn, formatMoney } from '@/lib/utils'
import { formatDateTimeInTimeZone } from '@/lib/time'

/** When this browser last asked Stripe, so a page load asks at most every ten minutes. */
const LAST_SYNC_KEY = 'flawless:stripe-sync:last'
const AUTO_SYNC_MS = 10 * 60_000

/** A card payment taken in the Stripe app that no sale accounts for yet. */
export interface CardPaymentToRecord {
  id: number
  amount_cents: number
  paid_at: string
  description: string | null
}

function readLastSync(): number {
  try {
    return Number(window.localStorage.getItem(LAST_SYNC_KEY)) || 0
  } catch {
    return 0
  }
}

function writeLastSync(ms: number) {
  try {
    window.localStorage.setItem(LAST_SYNC_KEY, String(ms))
  } catch {
    // Private mode or blocked storage: the next load just checks again.
  }
}

type SyncResult = { kind: 'ok'; found: number } | { kind: 'limited' } | { kind: 'failed'; message: string }

/** POST /api/pos/stripe-sync. Records the time of a check that went through. */
async function askStripe(): Promise<SyncResult> {
  try {
    const res = await fetch('/api/pos/stripe-sync', { method: 'POST' })
    const data = await res.json().catch(() => ({}))
    if (res.status === 429) return { kind: 'limited' }
    if (!res.ok) return { kind: 'failed', message: data.message ?? 'Could not check Stripe.' }
    writeLastSync(Date.now())
    return { kind: 'ok', found: Number(data.found) || 0 }
  } catch {
    return { kind: 'failed', message: 'Could not reach the server.' }
  }
}

/**
 * Card payments to record (094), above the till.
 *
 * Staff usually charge the card in the Stripe app first and ring the sale up
 * later. Every such payment the webhook could not tie to a waiting sale is
 * listed here, newest first, with one button that starts recording it. The
 * till does the rest; the server checks the sale against the charge to the
 * cent before it writes anything.
 *
 * Check Stripe asks Stripe directly for the last week's Tap to Pay payments,
 * for any the webhook never delivered. It runs on its own once a page load
 * when this browser last asked more than ten minutes ago.
 *
 * With nothing to record it is one quiet line and the button.
 *
 * Only the newest few are listed until someone asks for the rest, so a
 * backlog does not push the till off the screen.
 */
const SHOWN_FOLDED = 3

export function CardPaymentsToRecord({
  rows,
  recordingId,
  timeZone,
  disabled,
  onRecord,
}: {
  rows: CardPaymentToRecord[]
  recordingId: number | null
  /** The studio's zone (the page reads it from the first location). */
  timeZone: string
  disabled: boolean
  onRecord: (row: CardPaymentToRecord) => void
}) {
  const router = useRouter()
  const [checking, setChecking] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const hidden = Math.max(0, rows.length - SHOWN_FOLDED)
  // The one being recorded is always on screen, wherever it sits in the list.
  const shown =
    showAll || hidden === 0
      ? rows
      : rows.filter((row, i) => i < SHOWN_FOLDED || row.id === recordingId)

  /** Tell the desk what a check found, and show it. */
  function report(found: number, quiet: boolean) {
    if (found > 0) {
      toast.success(
        found === 1 ? 'Found 1 card payment Stripe had not sent.' : `Found ${found} card payments Stripe had not sent.`
      )
      router.refresh()
    } else if (!quiet) {
      toast.success('Up to date with Stripe.')
    }
  }

  async function checkStripe() {
    setChecking(true)
    try {
      const result = await askStripe()
      if (result.kind === 'limited') {
        toast.message('Stripe was checked less than a minute ago. Try again shortly.')
      } else if (result.kind === 'failed') {
        toast.error(result.message)
      } else {
        report(result.found, false)
      }
    } finally {
      setChecking(false)
    }
  }

  // Once per page load, when this browser has not asked for ten minutes.
  // Quiet: it only speaks up when it found something.
  useEffect(() => {
    if (Date.now() - readLastSync() < AUTO_SYNC_MS) return
    // Written before asking, so two tabs opening together ask once.
    writeLastSync(Date.now())
    let alive = true
    void askStripe().then((result) => {
      if (alive && result.kind === 'ok') report(result.found, true)
    })
    return () => {
      alive = false
    }
    // Mount only: a re-render must not ask Stripe again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const checkButton = (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => void checkStripe()}
      disabled={checking}
      className="gap-1.5 px-2"
    >
      <RefreshCw className={cn('h-3.5 w-3.5', checking && 'animate-spin')} strokeWidth={1.75} aria-hidden />
      {checking ? 'Checking…' : 'Check Stripe'}
    </Button>
  )

  if (rows.length === 0) {
    return (
      <div className="mt-8 flex flex-wrap items-center justify-between gap-3 text-sm text-[var(--color-muted)]">
        <span>No card payments waiting to be recorded.</span>
        {checkButton}
      </div>
    )
  }

  return (
    <Panel className="mt-8 p-5" aria-labelledby="to-record-heading">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="to-record-heading" className="label-caps">
            Card payments to record
          </h2>
          <p className="mt-1 max-w-prose text-xs text-[var(--color-muted)]">
            Charged in the Stripe app, but no sale is written for them yet. Record what each one
            was for.
          </p>
        </div>
        {checkButton}
      </div>

      <ul className="mt-4 divide-y divide-[var(--color-border)]">
        {shown.map((row) => {
          const on = recordingId === row.id
          return (
            <li key={row.id} className="flex flex-wrap items-center gap-x-5 gap-y-2 py-3">
              <span className="display w-28 text-2xl tabular-nums">{formatMoney(row.amount_cents)}</span>
              <span className="min-w-0 flex-1 text-sm">
                {formatDateTimeInTimeZone(new Date(row.paid_at), timeZone)}
                {row.description && (
                  <span className="block truncate text-xs text-[var(--color-muted)]">{row.description}</span>
                )}
              </span>
              {on ? (
                <span className="label-caps text-[var(--color-accent)]">Recording</span>
              ) : (
                <Button variant="subtle" size="sm" disabled={disabled} onClick={() => onRecord(row)}>
                  Record this sale
                </Button>
              )}
            </li>
          )
        })}
      </ul>

      {hidden > 0 && (
        <button
          type="button"
          onClick={() => setShowAll((v) => !v)}
          aria-expanded={showAll}
          className="label-caps mt-2 flex min-h-11 w-full items-center justify-center gap-2 border-t border-[var(--color-border)] pt-3 text-[var(--color-muted)] hover:text-[var(--color-accent)]"
        >
          {showAll ? 'Show fewer' : `Show all ${rows.length}`}
          <ChevronDown
            className={cn('h-4 w-4 transition-transform', showAll && 'rotate-180')}
            strokeWidth={1.75}
            aria-hidden
          />
        </button>
      )}
    </Panel>
  )
}
