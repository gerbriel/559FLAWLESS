'use client'

import * as React from 'react'
import { ArrowDown, ArrowUp } from 'lucide-react'

/**
 * A round button pinned to the bottom-right corner on a phone that jumps down
 * the page to the part that matters (the payment panel on Sales, the end of
 * the list on Inventory), so nobody has to thumb through the whole catalogue
 * to reach it. Once that part is on screen the arrow turns round and goes back
 * to the top. Hidden from lg up, where both halves are on screen together.
 *
 * `raised` lifts it clear of a bar pinned along the bottom edge.
 */
export function JumpButton({
  targetId,
  label,
  raised = false,
}: {
  /** The element to jump to. */
  targetId: string
  /** What is down there, for a screen reader: "payment", "the end of the list". */
  label: string
  raised?: boolean
}) {
  const [seen, setSeen] = React.useState(false)

  React.useEffect(() => {
    const el = document.getElementById(targetId)
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(([entry]) => setSeen(entry.isIntersecting), {
      rootMargin: '0px 0px -96px 0px',
    })
    io.observe(el)
    return () => io.disconnect()
  }, [targetId])

  function go() {
    if (seen) {
      window.scrollTo({ top: 0, behavior: 'smooth' })
    } else {
      document.getElementById(targetId)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }

  const Icon = seen ? ArrowUp : ArrowDown
  return (
    <button
      type="button"
      onClick={go}
      aria-label={seen ? 'Back to the top' : `Jump down to ${label}`}
      className={`fixed right-4 z-40 flex h-12 w-12 items-center justify-center rounded-full border border-[var(--color-border)] bg-[var(--color-foreground)] text-[var(--color-background)] shadow-[0_4px_16px_rgba(0,0,0,0.18)] transition-[bottom] lg:hidden ${
        raised
          ? 'bottom-[calc(5.5rem+env(safe-area-inset-bottom))]'
          : 'bottom-[calc(1rem+env(safe-area-inset-bottom))]'
      }`}
    >
      <Icon className="h-5 w-5" strokeWidth={1.75} aria-hidden />
    </button>
  )
}
