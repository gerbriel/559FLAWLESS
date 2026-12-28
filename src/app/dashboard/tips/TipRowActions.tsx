'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Select } from '@/components/ui/field'

/**
 * A manager's two corrections on a tip: who it was for, and removing it.
 * The route checks the role again; this only offers the controls.
 */
export function TipRowActions({
  tipId,
  amount,
  providerId,
  staff,
  throughStripe,
}: {
  tipId: number
  amount: string
  providerId: string | null
  staff: { id: string; name: string }[]
  /** Charged to a card through Stripe: removing it here does not refund it. */
  throughStripe: boolean
}) {
  const router = useRouter()
  const [busy, setBusy] = useState(false)

  async function send(method: 'PATCH' | 'DELETE', body: object | null, done: string) {
    setBusy(true)
    try {
      const res = await fetch(`/api/tips/${tipId}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data.message ?? 'Could not change that tip.')
        return
      }
      toast.success(done)
      router.refresh()
    } catch {
      toast.error('Could not reach the server.')
    } finally {
      setBusy(false)
    }
  }

  function remove() {
    const warning = throughStripe
      ? `Remove this ${amount} tip from the book? The card was still charged. Refund it in Stripe if it should not have been.`
      : `Remove this ${amount} tip from the book?`
    if (!window.confirm(warning)) return
    void send('DELETE', null, 'Tip removed.')
  }

  return (
    <span className="flex flex-wrap items-center gap-2">
      <Select
        aria-label="Who the tip is for"
        value={providerId ?? ''}
        disabled={busy}
        onChange={(e) => {
          if (e.target.value) void send('PATCH', { providerId: e.target.value }, 'Tip moved.')
        }}
        className="w-auto"
      >
        {!staff.some((m) => m.id === providerId) && <option value="">Pick who it is for</option>}
        {staff.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
          </option>
        ))}
      </Select>
      <Button variant="subtle" size="sm" disabled={busy} onClick={remove}>
        Remove
      </Button>
    </span>
  )
}
