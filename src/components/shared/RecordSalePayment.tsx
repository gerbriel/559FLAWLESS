'use client'

import { useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { createClient } from '@/lib/supabase/client'
import { pingEmailDispatch } from '@/lib/email-ping'
import { Button } from '@/components/ui/button'
import { Field, Input, Select } from '@/components/ui/field'
import { formatMoney } from '@/lib/utils'

/** What one part of a sale still owes. */
export type SaleDue =
  | { kind: 'visit'; appointmentId: string; cents: number; totalCents: number; takenCents: number }
  | { kind: 'order'; orderId: number; cents: number }

const METHODS = [
  { value: 'cash', label: 'Cash' },
  { value: 'card', label: 'Card' },
  { value: 'apple_pay', label: 'Apple Pay' },
  { value: 'zelle', label: 'Zelle' },
  { value: 'venmo', label: 'Venmo' },
  { value: 'cashapp', label: 'Cash App' },
  { value: 'paypal', label: 'PayPal' },
  { value: 'gift_card', label: 'Gift card' },
  { value: 'other', label: 'Other' },
] as const
type Method = (typeof METHODS)[number]['value']

/** Dollars as typed to integer cents, or null when it is not an amount. */
function toCents(raw: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, '')
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null
  const [whole, frac = ''] = cleaned.split('.')
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'))
}

/**
 * Record money received on a sale that still owes, from its row on Orders:
 * how much, and how it was paid. The same record_payment() the visit page
 * uses, so the balance everywhere is the same arithmetic.
 *
 * It records money already in hand. It does not charge a card: a card taken
 * here was run somewhere else (the Stripe app, a reader) and is being noted.
 *
 * The amount fills the visit first, then any order on the sale, and can never
 * be more than what is owed.
 */
export function RecordSalePayment({ dues }: { dues: SaleDue[] }) {
  const router = useRouter()
  const owed = dues.reduce((sum, d) => sum + d.cents, 0)
  const [open, setOpen] = useState(false)
  const [amount, setAmount] = useState((owed / 100).toFixed(2))
  const [method, setMethod] = useState<Method>('cash')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)

  if (owed <= 0) return null

  const cents = toCents(amount)
  const error =
    cents === null || cents === 0
      ? 'Type an amount like 25.00.'
      : cents > owed
        ? `Only ${formatMoney(owed)} is owed.`
        : null

  async function record(e: React.FormEvent) {
    e.preventDefault()
    if (error || cents === null || sending.current) return
    sending.current = true
    setBusy(true)
    const supabase = createClient()
    let left = cents
    let recorded = 0
    let failed: string | null = null
    for (const due of dues) {
      if (left <= 0) break
      const take = Math.min(left, due.cents)
      const { error: rpcError } =
        due.kind === 'visit'
          ? await supabase.rpc('record_payment', {
              p_amount_cents: take,
              // A first, partial payment on a visit is its deposit, so the
              // deposit flag the reminders read moves with it.
              p_kind: due.takenCents === 0 && take < due.totalCents ? 'deposit' : 'service',
              p_method: method,
              p_appointment: due.appointmentId,
              p_note: note.trim() || null,
            })
          : await supabase.rpc('record_payment', {
              p_amount_cents: take,
              p_kind: 'product',
              p_method: method,
              p_order: due.orderId,
              p_note: note.trim() || null,
            })
      if (rpcError) {
        failed = rpcError.message || 'Could not record that payment.'
        break
      }
      recorded += take
      left -= take
    }
    sending.current = false
    setBusy(false)

    if (recorded > 0) {
      pingEmailDispatch()
      toast.success(`${formatMoney(recorded)} recorded.`)
    }
    if (failed) {
      toast.error(
        recorded > 0 ? `${formatMoney(cents - recorded)} did not record. ${failed}` : failed,
        { duration: 12000 }
      )
    }
    if (recorded > 0) {
      setNote('')
      setOpen(false)
      router.refresh()
    }
  }

  if (!open) {
    return (
      <Button
        size="sm"
        onClick={() => {
          setAmount((owed / 100).toFixed(2))
          setOpen(true)
        }}
      >
        Record payment
      </Button>
    )
  }

  return (
    <form
      onSubmit={record}
      data-ui="panel"
      className="w-full max-w-md space-y-3 border border-[var(--color-border)] bg-[var(--color-surface)] p-4"
    >
      <p className="label-caps text-[var(--color-muted)]">Record payment, {formatMoney(owed)} owed</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Amount ($)" htmlFor="rsp_amount" error={amount.trim() === '' ? undefined : (error ?? undefined)}>
          <Input
            id="rsp_amount"
            inputMode="decimal"
            autoComplete="off"
            value={amount}
            disabled={busy}
            onChange={(e) => setAmount(e.target.value)}
          />
        </Field>
        <Field label="Paid by" htmlFor="rsp_method">
          <Select id="rsp_method" value={method} disabled={busy} onChange={(e) => setMethod(e.target.value as Method)}>
            {METHODS.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <Field label="Note" htmlFor="rsp_note" hint="Optional. This records money already received. It does not charge a card.">
        <Input id="rsp_note" value={note} maxLength={200} disabled={busy} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy || !!error}>
          {busy ? 'Recording…' : cents && !error ? `Record ${formatMoney(cents)}` : 'Record'}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
