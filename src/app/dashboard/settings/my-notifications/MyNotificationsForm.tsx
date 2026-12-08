'use client'

import { useState } from 'react'
import { toast } from 'sonner'
import { createClient } from '@/lib/supabase/client'
import { NOTIFICATION_CATEGORIES } from '@/lib/notification-categories'
import type { NotificationCategory } from '@/types/database'

/**
 * One switch per kind of notification. Each saves on its own, optimistically,
 * by upserting this person's row; RLS refuses a row for anyone else.
 */
export function MyNotificationsForm({
  userId,
  initial,
}: {
  userId: string
  initial: Record<NotificationCategory, boolean>
}) {
  const [values, setValues] = useState(initial)
  const [busy, setBusy] = useState<NotificationCategory | null>(null)

  async function toggle(category: NotificationCategory, next: boolean) {
    setValues((v) => ({ ...v, [category]: next }))
    setBusy(category)
    const { error } = await createClient()
      .from('staff_notification_prefs')
      .upsert(
        { user_id: userId, category, enabled: next, updated_at: new Date().toISOString() },
        { onConflict: 'user_id,category' }
      )
    setBusy(null)

    if (error) {
      setValues((v) => ({ ...v, [category]: !next }))
      toast.error('Could not save that. Try again.')
    }
  }

  return (
    <ul className="divide-y divide-[var(--color-border)]">
      {NOTIFICATION_CATEGORIES.map((c) => {
        const id = `notify_${c.id}`
        const checked = values[c.id]
        return (
          <li key={c.id} className="flex items-start justify-between gap-6 py-5 first:pt-0 last:pb-0">
            <label htmlFor={id} className="min-w-0">
              <span className="block text-sm">{c.label}</span>
              <span className="mt-1 block text-xs leading-relaxed text-[var(--color-muted)]">
                {c.description}
              </span>
              <span className="mt-1 block text-xs text-[var(--color-muted)]">
                For example: <span className="text-[var(--color-foreground)]">{c.example}</span>
              </span>
            </label>
            <button
              id={id}
              type="button"
              role="switch"
              aria-checked={checked}
              disabled={busy === c.id}
              onClick={() => toggle(c.id, !checked)}
              className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                checked ? 'bg-[var(--color-accent)]' : 'bg-[var(--color-border)]'
              }`}
            >
              <span
                aria-hidden
                className={`inline-block h-5 w-5 rounded-full bg-[var(--color-background)] shadow transition-transform ${
                  checked ? 'translate-x-5' : 'translate-x-0.5'
                }`}
              />
            </button>
          </li>
        )
      })}
    </ul>
  )
}
