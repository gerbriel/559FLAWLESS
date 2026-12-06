'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

interface Counts {
  linked: number
  added: number
  updated: number
  skipped: number
}

/** "3 added, 1 linked to an account, 2 updated." or a quiet "Up to date with Stripe." */
function summary(c: Counts): string {
  const parts: string[] = []
  if (c.added) parts.push(`${c.added} added`)
  if (c.linked) parts.push(`${c.linked} linked to ${c.linked === 1 ? 'an account' : 'accounts'}`)
  if (c.updated) parts.push(`${c.updated} updated`)
  if (c.skipped) parts.push(`${c.skipped} skipped`)
  return parts.length ? `${parts.join(', ')}.` : 'Up to date with Stripe.'
}

/**
 * Import from Stripe (094). Brings customers added in the Stripe dashboard or
 * app onto the client list: linked to the account with the same email, or
 * added here as Not signed up. Manager and up; the route checks again.
 */
export function StripeImportButton() {
  const router = useRouter()
  const [busy, setBusy] = useState(false)

  async function run() {
    setBusy(true)
    try {
      const res = await fetch('/api/clients/stripe-import', { method: 'POST' })
      const data = await res.json().catch(() => ({}))
      if (res.status === 429) {
        toast.message('Stripe was checked less than a minute ago. Try again shortly.')
        return
      }
      if (!res.ok) {
        toast.error(data.message ?? 'Could not import from Stripe.')
        if (res.status === 500) router.refresh()
        return
      }
      const counts: Counts = {
        linked: Number(data.linked) || 0,
        added: Number(data.added) || 0,
        updated: Number(data.updated) || 0,
        skipped: Number(data.skipped) || 0,
      }
      toast.success(summary(counts), {
        description: data.more ? 'Only the newest 2000 customers in Stripe were checked.' : undefined,
      })
      router.refresh()
    } catch {
      toast.error('Could not reach the server.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Button type="button" variant="subtle" size="sm" onClick={run} disabled={busy} className="gap-1.5">
      <RefreshCw className={cn('h-3.5 w-3.5', busy && 'animate-spin')} strokeWidth={1.75} aria-hidden />
      {busy ? 'Importing…' : 'Import from Stripe'}
    </Button>
  )
}
