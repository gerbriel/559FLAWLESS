'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { ExternalLink } from 'lucide-react'
import { Button } from '@/components/ui/button'

/**
 * What can be done to a till sale that is still waiting for its card payment,
 * from the Orders list: open its payment page again, or call it off.
 *
 * Cancelling goes through the same route the till uses, which closes the
 * Stripe link first and refuses if it was just paid. Nothing was charged and
 * no stock moved, so there is nothing else to undo; the products can simply be
 * rung up again another way.
 */
export function AwaitingSaleActions({
  ticketId,
  checkoutUrl,
}: {
  ticketId: number
  checkoutUrl: string | null
}) {
  const router = useRouter()
  const [busy, setBusy] = useState(false)

  async function cancel() {
    if (!confirm('Cancel this sale? The payment link is closed and nothing is charged.')) return
    setBusy(true)
    try {
      const res = await fetch(`/api/pos/ticket/${ticketId}/cancel`, { method: 'POST' })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data.message ?? 'Could not cancel that sale.')
        return
      }
      toast.success('Sale cancelled. Nothing was charged.')
      router.refresh()
    } catch {
      toast.error('Could not reach the server.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-3">
      {checkoutUrl && (
        <a
          href={checkoutUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="label-caps inline-flex min-h-9 items-center gap-1.5 text-[var(--color-muted)] hover:text-[var(--color-accent)]"
        >
          Open payment page <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden />
        </a>
      )}
      <Button size="sm" variant="subtle" onClick={cancel} disabled={busy}>
        {busy ? 'Cancelling…' : 'Cancel sale'}
      </Button>
    </div>
  )
}
