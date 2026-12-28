'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Field, Input, Select, Textarea } from '@/components/ui/field'
import { Modal } from '@/components/ui/modal'
import { formatMoney } from '@/lib/utils'
import type { Refundable } from '@/lib/refunds'

/** Dollars as typed to integer cents, or null when it is not an amount. */
function toCents(raw: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, '')
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null
  const [whole, frac = ''] = cleaned.split('.')
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'))
}

const dollars = (cents: number) => (cents / 100).toFixed(2)

const REASONS = [
  { value: 'requested_by_customer', label: 'The client asked for it' },
  { value: 'duplicate', label: 'Charged twice' },
  { value: 'fraudulent', label: 'Fraud' },
] as const

/**
 * Refund a card sale without leaving the app (manager and admin).
 *
 * The button only opens the dialog; the dialog asks the server what that
 * payment paid for and what can still go back, and the server works every
 * limit out again when the refund is sent. Three things stand between a slip
 * and money leaving: the amounts are capped, a reason is required, and the
 * total has to be typed out before the button unlocks.
 *
 * The one-time key is made when the dialog opens, so pressing Refund twice,
 * or a retry after a dropped connection, is the same refund at Stripe.
 */
export function RefundSale({ payments }: { payments: { intentId: string; cents: number }[] }) {
  const [open, setOpen] = useState(false)
  if (payments.length === 0) return null
  return (
    <>
      <Button variant="subtle" size="sm" onClick={() => setOpen(true)}>
        Refund
      </Button>
      {open && <RefundDialog payments={payments} onClose={() => setOpen(false)} />}
    </>
  )
}

function RefundDialog({
  payments,
  onClose,
}: {
  payments: { intentId: string; cents: number }[]
  onClose: () => void
}) {
  const router = useRouter()
  const [intentId, setIntentId] = useState(payments[0].intentId)
  // Bumped when the server refuses or fails a refund: the form starts over
  // with a fresh look at Stripe and a fresh key, so what is sent next is
  // never measured against stale figures.
  const [attempt, setAttempt] = useState(0)
  return (
    <RefundForm
      // A different payment is a different refund: fresh amounts, fresh key.
      key={`${intentId}:${attempt}`}
      onStartOver={() => setAttempt((n) => n + 1)}
      intentId={intentId}
      payments={payments}
      onPick={setIntentId}
      onClose={onClose}
      onDone={() => {
        onClose()
        router.refresh()
      }}
    />
  )
}

type Loaded = { state: 'loading' } | { state: 'failed'; message: string } | { state: 'ready'; data: Refundable }

function RefundForm({
  intentId,
  payments,
  onPick,
  onClose,
  onDone,
  onStartOver,
}: {
  intentId: string
  payments: { intentId: string; cents: number }[]
  onPick: (intentId: string) => void
  onClose: () => void
  onDone: () => void
  onStartOver: () => void
}) {
  const [requestKey] = useState(() => crypto.randomUUID())
  // State lags a tick behind a double tap; a ref does not.
  const sending = useRef(false)
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' })
  const [amounts, setAmounts] = useState<Record<string, string>>({})
  const [reason, setReason] = useState<(typeof REASONS)[number]['value']>('requested_by_customer')
  const [note, setNote] = useState('')
  const [restock, setRestock] = useState(false)
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)

  // Asked once per payment (the form is keyed on it). Nothing is prefilled:
  // every amount going back is typed, or tapped, on purpose.
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const res = await fetch(`/api/refunds?intent=${encodeURIComponent(intentId)}`)
        const data = await res.json().catch(() => ({}))
        if (!alive) return
        setLoaded(
          res.ok && data.refundable
            ? { state: 'ready', data: data.refundable as Refundable }
            : { state: 'failed', message: data.message ?? 'Could not read that payment.' }
        )
      } catch {
        if (alive) setLoaded({ state: 'failed', message: 'Could not reach the server.' })
      }
    })()
    return () => {
      alive = false
    }
  }, [intentId])

  const data = loaded.state === 'ready' ? loaded.data : null
  const lines = (data?.parts ?? []).map((part) => {
    const raw = amounts[part.key] ?? ''
    const cents = raw.trim() === '' ? 0 : toCents(raw)
    const error =
      cents === null
        ? 'Type an amount like 25.00.'
        : cents > part.refundableCents
          ? `At most ${formatMoney(part.refundableCents)}.`
          : null
    return { part, raw, cents: cents ?? 0, error }
  })
  const total = lines.reduce((sum, l) => sum + (l.error ? 0 : l.cents), 0)
  const anyError = lines.some((l) => l.error)
  const overStripe = !!data && total > data.remainingCents
  const confirmed = total > 0 && toCents(confirm) === total
  const fullOrder = lines.some(
    (l) => l.part.kind === 'order' && l.part.hasProducts && l.cents > 0 && l.cents === l.part.refundableCents && l.part.refundedCents === 0
  )
  const ready = !!data && total > 0 && !anyError && !overStripe && note.trim().length >= 3 && confirmed

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!ready || busy || sending.current) return
    sending.current = true
    setBusy(true)
    try {
      const res = await fetch('/api/refunds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: requestKey,
          intentId,
          parts: lines.filter((l) => l.cents > 0).map((l) => ({ key: l.part.key, amountCents: l.cents })),
          confirmCents: total,
          reason,
          note: note.trim(),
          restock: restock && fullOrder,
        }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(body.message ?? 'The refund did not go through.', { duration: 15000 })
        // Anything past a plain validation error may have changed what is
        // left: look again before another try.
        if (res.status >= 409) onStartOver()
        return
      }
      if (body.warning) toast.warning(body.warning, { duration: 15000 })
      toast.success(`Refunded ${formatMoney(total)}.`, {
        description: 'It reaches the client\'s card in 5 to 10 business days.',
      })
      onDone()
    } catch {
      toast.error('Could not reach the server. Check the sale before trying again.', { duration: 15000 })
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  return (
    <Modal
      label="Refund a card payment"
      title="Refund"
      onClose={onClose}
      busy={busy}
      onSubmit={submit}
      width="md"
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={!ready || busy}>
            {busy ? 'Refunding…' : total > 0 ? `Refund ${formatMoney(total)}` : 'Refund'}
          </Button>
        </div>
      }
    >
      <div className="space-y-5 text-sm">
        {payments.length > 1 && (
          <Field label="Which card payment" htmlFor="refund_payment">
            <Select id="refund_payment" value={intentId} disabled={busy} onChange={(e) => onPick(e.target.value)}>
              {payments.map((p, i) => (
                <option key={p.intentId} value={p.intentId}>
                  Payment {i + 1}: {formatMoney(p.cents)}
                </option>
              ))}
            </Select>
          </Field>
        )}

        {loaded.state === 'loading' && <p className="text-[var(--color-muted)]">Checking with Stripe…</p>}
        {loaded.state === 'failed' && <p className="text-amber-700 dark:text-amber-400">{loaded.message}</p>}

        {data && (
          <>
            <p className="text-[var(--color-muted)]">
              {data.card ?? 'Card'} was charged {formatMoney(data.chargedCents)}.{' '}
              {data.remainingCents < data.chargedCents
                ? `${formatMoney(data.chargedCents - data.remainingCents)} has already gone back, so ${formatMoney(data.remainingCents)} is left.`
                : 'None of it has been refunded.'}
            </p>

            {data.remainingCents === 0 || lines.every((l) => l.part.refundableCents === 0) ? (
              <p>There is nothing left to refund on this payment.</p>
            ) : (
              <>
                <div className="space-y-3">
                  {lines.map(({ part, raw, error }) => (
                    <Field
                      key={part.key}
                      label={`${part.label} ($)`}
                      htmlFor={`refund_${part.key}`}
                      hint={
                        part.refundableCents === 0
                          ? 'Already refunded.'
                          : `Paid ${formatMoney(part.paidCents)}. Up to ${formatMoney(part.refundableCents)} can go back.`
                      }
                      error={error ?? undefined}
                    >
                      <div className="flex items-stretch gap-2">
                        <Input
                          id={`refund_${part.key}`}
                          inputMode="decimal"
                          autoComplete="off"
                          placeholder="0.00"
                          value={raw}
                          disabled={busy || part.refundableCents === 0}
                          onChange={(e) => setAmounts((cur) => ({ ...cur, [part.key]: e.target.value }))}
                          className="min-w-0 flex-1"
                        />
                        <Button
                          type="button"
                          variant="subtle"
                          disabled={busy || part.refundableCents === 0}
                          onClick={() => setAmounts((cur) => ({ ...cur, [part.key]: dollars(part.refundableCents) }))}
                          className="shrink-0"
                        >
                          All of it
                        </Button>
                      </div>
                    </Field>
                  ))}
                </div>

                {fullOrder && (
                  <label className="flex items-start gap-3">
                    <input
                      type="checkbox"
                      checked={restock}
                      disabled={busy}
                      onChange={(e) => setRestock(e.target.checked)}
                      className="mt-1"
                    />
                    <span>
                      The products came back. Put them on the shelf again.
                      <span className="block text-xs text-[var(--color-muted)]">
                        Leave this off if the client is keeping them or they cannot be resold.
                      </span>
                    </span>
                  </label>
                )}

                <Field label="Reason" htmlFor="refund_reason">
                  <Select
                    id="refund_reason"
                    value={reason}
                    disabled={busy}
                    onChange={(e) => setReason(e.target.value as typeof reason)}
                  >
                    {REASONS.map((r) => (
                      <option key={r.value} value={r.value}>
                        {r.label}
                      </option>
                    ))}
                  </Select>
                </Field>

                <Field
                  label="What happened"
                  htmlFor="refund_note"
                  hint="Kept on the sale with your name, for whoever looks at it later."
                >
                  <Textarea
                    id="refund_note"
                    value={note}
                    maxLength={300}
                    disabled={busy}
                    onChange={(e) => setNote(e.target.value)}
                  />
                </Field>

                {overStripe && (
                  <p className="text-amber-700 dark:text-amber-400">
                    That is more than the {formatMoney(data.remainingCents)} Stripe has left on this payment.
                  </p>
                )}

                {total > 0 && !anyError && !overStripe && (
                  <Field
                    label={`Type ${dollars(total)} to confirm`}
                    htmlFor="refund_confirm"
                    hint={`${formatMoney(total)} goes back to the card. A refund cannot be undone.`}
                  >
                    <Input
                      id="refund_confirm"
                      inputMode="decimal"
                      autoComplete="off"
                      value={confirm}
                      disabled={busy}
                      onChange={(e) => setConfirm(e.target.value)}
                    />
                  </Field>
                )}
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
