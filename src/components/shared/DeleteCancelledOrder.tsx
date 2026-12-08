'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { Trash2 } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'

/**
 * Remove a cancelled sale from the list for good. Only for an order that is
 * cancelled and took no money: nothing was charged and no stock moved, so
 * there is nothing to reverse, and the row is only clutter (a test, a sale
 * the client walked away from). Anything paid is refunded, never deleted.
 *
 * The delete names the status again, so a sale that was paid in the meantime
 * cannot be removed by a stale button; RLS decides who may delete at all.
 */
export function DeleteCancelledOrder({ orderId, label }: { orderId: number; label: string }) {
  const router = useRouter()
  const [busy, setBusy] = useState(false)

  async function remove() {
    if (!confirm(`Delete cancelled sale ${label}? This cannot be undone.`)) return
    setBusy(true)
    const { data, error } = await createClient()
      .from('orders')
      .delete()
      .eq('id', orderId)
      .eq('status', 'cancelled')
      .select('id')
    setBusy(false)
    if (error || (data ?? []).length !== 1) {
      toast.error(error?.message || 'Could not delete that sale.')
      return
    }
    toast.success(`${label} deleted.`)
    router.refresh()
  }

  return (
    <button
      type="button"
      onClick={remove}
      disabled={busy}
      className="label-caps mt-2 inline-flex min-h-9 items-center gap-1.5 text-[var(--color-muted)] hover:text-red-700 disabled:opacity-50 dark:hover:text-red-400"
    >
      <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden />
      {busy ? 'Deleting…' : 'Delete'}
    </button>
  )
}
