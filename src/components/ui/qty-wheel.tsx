'use client'

import * as React from 'react'
import { cn } from '@/lib/utils'

const ROW = 44

/**
 * A quantity wheel: flick up or down and the number in the band is the value,
 * like the drum on a combination lock. Built on native scrolling with scroll
 * snap, so it has a phone's own momentum and needs no gesture code. Arrow keys,
 * Page Up/Down, Home and End work for a keyboard, and it reads as a spin
 * button to a screen reader.
 */
export function QtyWheel({
  value,
  onChange,
  min = 0,
  max = 99,
  label,
  className,
}: {
  value: number
  onChange: (next: number) => void
  min?: number
  max?: number
  label: string
  className?: string
}) {
  const ref = React.useRef<HTMLDivElement>(null)
  const frame = React.useRef<number | null>(null)
  const clamped = Math.min(Math.max(Math.round(value), min), max)
  const count = max - min + 1

  // Follow a value set from outside (typing in the box, a reset) without
  // fighting a scroll that is already resting on it.
  React.useEffect(() => {
    const el = ref.current
    if (!el) return
    if (Math.round(el.scrollTop / ROW) !== clamped - min) el.scrollTop = (clamped - min) * ROW
  }, [clamped, min])

  React.useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current)
    },
    []
  )

  function onScroll() {
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => {
      const el = ref.current
      if (!el) return
      const next = Math.min(Math.max(Math.round(el.scrollTop / ROW) + min, min), max)
      if (next !== clamped) onChange(next)
    })
  }

  function onKeyDown(e: React.KeyboardEvent) {
    const step =
      e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : e.key === 'PageDown' ? 10 : e.key === 'PageUp' ? -10 : 0
    const next = e.key === 'Home' ? min : e.key === 'End' ? max : step ? clamped + step : null
    if (next === null) return
    e.preventDefault()
    onChange(Math.min(Math.max(next, min), max))
  }

  return (
    <div className={cn('relative h-[132px] w-24 select-none', className)}>
      {/* The band the chosen number rests in. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-[44px] h-[44px] rounded-[var(--radius-control,0)] border border-[var(--color-accent)] bg-[var(--color-clay-soft)] dark:bg-transparent"
      />
      <div
        ref={ref}
        role="spinbutton"
        tabIndex={0}
        aria-label={label}
        aria-valuenow={clamped}
        aria-valuemin={min}
        aria-valuemax={max}
        onScroll={onScroll}
        onKeyDown={onKeyDown}
        className="relative h-full snap-y snap-mandatory overflow-y-auto overscroll-contain py-[44px] outline-none [scrollbar-width:none] focus-visible:ring-1 focus-visible:ring-[var(--color-accent)] [&::-webkit-scrollbar]:hidden"
        style={{
          maskImage: 'linear-gradient(to bottom, transparent, black 30%, black 70%, transparent)',
          WebkitMaskImage: 'linear-gradient(to bottom, transparent, black 30%, black 70%, transparent)',
        }}
      >
        {Array.from({ length: count }, (_, i) => {
          const n = i + min
          return (
            <div
              key={n}
              onClick={() => onChange(n)}
              className={cn(
                'flex h-[44px] snap-center items-center justify-center tabular-nums transition-colors',
                n === clamped
                  ? 'text-2xl text-[var(--color-foreground)]'
                  : 'text-lg text-[var(--color-muted)]'
              )}
            >
              {n}
            </div>
          )
        })}
      </div>
    </div>
  )
}
