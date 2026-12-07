'use client'

import * as React from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { cn } from '@/lib/utils'

const ROW = 44

/**
 * A quantity wheel with every way in:
 *   - flick or scroll it (native scrolling with snap, so a phone's momentum),
 *   - drag it with a mouse,
 *   - click a number above or below the band to roll to it,
 *   - press the arrows to step by one, or hold one to run,
 *   - tap the number in the band and type the value,
 *   - arrow keys, Page Up/Down, Home and End from the keyboard.
 * The number resting in the band is the value. Reads as a spin button to a
 * screen reader.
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
  const repeat = React.useRef<number | null>(null)
  const drag = React.useRef<{ y: number; top: number; moved: boolean } | null>(null)
  const [typing, setTyping] = React.useState<string | null>(null)

  const clamp = React.useCallback((n: number) => Math.min(Math.max(Math.round(n), min), max), [min, max])
  const current = clamp(value)
  const count = max - min + 1

  // The latest value and setter, for the hold-to-run timer.
  const live = React.useRef({ current, onChange })
  React.useEffect(() => {
    live.current = { current, onChange }
  }, [current, onChange])

  // Follow a value set from outside (typing, an arrow, a reset) without
  // fighting a scroll that is already resting on it.
  React.useEffect(() => {
    const el = ref.current
    if (!el || drag.current) return
    if (Math.round(el.scrollTop / ROW) !== current - min) {
      el.scrollTo({ top: (current - min) * ROW, behavior: 'smooth' })
    }
  }, [current, min])

  // Start on the value, without the smooth roll from zero.
  React.useLayoutEffect(() => {
    const el = ref.current
    if (el) el.scrollTop = (current - min) * ROW
    // Only on mount: later changes are handled by the effect above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const stopRepeat = React.useCallback(() => {
    if (repeat.current !== null) {
      window.clearTimeout(repeat.current)
      window.clearInterval(repeat.current)
      repeat.current = null
    }
  }, [])

  React.useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current)
      stopRepeat()
    },
    [stopRepeat]
  )

  function onScroll() {
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => {
      const el = ref.current
      if (!el) return
      const next = clamp(Math.round(el.scrollTop / ROW) + min)
      if (next !== live.current.current) onChange(next)
    })
  }

  function step(by: number) {
    const { current: now, onChange: set } = live.current
    const next = clamp(now + by)
    if (next !== now) set(next)
  }

  /** One step now; held down, it runs after a short pause. */
  function startRepeat(by: number) {
    stopRepeat()
    step(by)
    repeat.current = window.setTimeout(() => {
      repeat.current = window.setInterval(() => step(by), 70)
    }, 380)
  }

  function onKeyDown(e: React.KeyboardEvent) {
    const by =
      e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : e.key === 'PageDown' ? 10 : e.key === 'PageUp' ? -10 : 0
    const next = e.key === 'Home' ? min : e.key === 'End' ? max : by ? current + by : null
    if (next === null) {
      // A digit starts typing straight away.
      if (/^\d$/.test(e.key)) {
        e.preventDefault()
        setTyping(e.key)
      } else if (e.key === 'Enter') {
        e.preventDefault()
        setTyping(String(current))
      }
      return
    }
    e.preventDefault()
    onChange(clamp(next))
  }

  // Mouse drag. Touch already scrolls natively, so this is for a pointer that
  // cannot flick.
  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.pointerType !== 'mouse' || e.button !== 0) return
    const el = ref.current
    if (!el) return
    drag.current = { y: e.clientY, top: el.scrollTop, moved: false }
    el.setPointerCapture(e.pointerId)
    el.style.scrollSnapType = 'none'
  }
  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const d = drag.current
    const el = ref.current
    if (!d || !el) return
    const dy = e.clientY - d.y
    if (Math.abs(dy) > 3) d.moved = true
    el.scrollTop = d.top - dy
  }
  function onPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    const d = drag.current
    const el = ref.current
    if (!d || !el) return
    drag.current = null
    el.releasePointerCapture(e.pointerId)
    el.style.scrollSnapType = ''
    if (d.moved) {
      el.scrollTo({ top: Math.round(el.scrollTop / ROW) * ROW, behavior: 'smooth' })
    } else {
      // A plain click: roll to the row that was clicked, or type if it was the band.
      const row = Math.floor((e.clientY - el.getBoundingClientRect().top + el.scrollTop - ROW) / ROW)
      const clicked = clamp(row + min)
      if (clicked === current) setTyping(String(current))
      else onChange(clicked)
    }
  }

  function commitTyping() {
    if (typing === null) return
    const n = Number(typing)
    if (typing.trim() !== '' && Number.isFinite(n)) onChange(clamp(n))
    setTyping(null)
  }

  const arrow =
    'flex h-8 w-full items-center justify-center text-[var(--color-muted)] transition-colors hover:text-[var(--color-foreground)] disabled:opacity-30'

  return (
    <div className={cn('w-24 select-none', className)}>
      <button
        type="button"
        aria-label="One fewer"
        disabled={current <= min}
        onPointerDown={() => startRepeat(-1)}
        onPointerUp={stopRepeat}
        onPointerLeave={stopRepeat}
        onPointerCancel={stopRepeat}
        onClick={(e) => {
          // Keyboard and assistive clicks arrive with no pointer; step once.
          if (e.detail === 0) step(-1)
        }}
        className={arrow}
      >
        <ChevronUp className="h-5 w-5" strokeWidth={1.5} aria-hidden />
      </button>

      <div className="relative h-[132px]">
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
          aria-valuenow={current}
          aria-valuemin={min}
          aria-valuemax={max}
          onScroll={onScroll}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onClick={(e) => {
            // Touch and pen taps (mouse clicks are handled on pointer up).
            if ((e.nativeEvent as PointerEvent).pointerType === 'mouse') return
            const el = ref.current
            if (!el) return
            const row = Math.floor((e.clientY - el.getBoundingClientRect().top + el.scrollTop - ROW) / ROW)
            const clicked = clamp(row + min)
            if (clicked === current) setTyping(String(current))
            else onChange(clicked)
          }}
          className="relative h-full cursor-grab snap-y snap-mandatory overflow-y-auto overscroll-contain py-[44px] outline-none [scrollbar-width:none] focus-visible:ring-1 focus-visible:ring-[var(--color-accent)] active:cursor-grabbing [&::-webkit-scrollbar]:hidden"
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
                className={cn(
                  'flex h-[44px] snap-center items-center justify-center tabular-nums transition-colors',
                  n === current
                    ? 'text-2xl text-[var(--color-foreground)]'
                    : 'text-lg text-[var(--color-muted)]',
                  n === current && typing !== null && 'opacity-0'
                )}
              >
                {n}
              </div>
            )
          })}
        </div>

        {/* Typing: the band becomes a number box. Enter or leaving it commits,
            Escape puts it back. 16px text so an iPhone does not zoom the page. */}
        {typing !== null && (
          <input
            autoFocus
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            aria-label={`${label}, type a number`}
            value={typing}
            onChange={(e) => setTyping(e.target.value.replace(/[^0-9]/g, '').slice(0, 4))}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={commitTyping}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitTyping()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setTyping(null)
              }
            }}
            className="absolute inset-x-0 top-[44px] h-[44px] w-full rounded-[var(--radius-control,0)] border border-[var(--color-accent)] bg-[var(--color-surface)] text-center text-2xl tabular-nums text-[var(--color-foreground)] outline-none"
          />
        )}
      </div>

      <button
        type="button"
        aria-label="One more"
        disabled={current >= max}
        onPointerDown={() => startRepeat(1)}
        onPointerUp={stopRepeat}
        onPointerLeave={stopRepeat}
        onPointerCancel={stopRepeat}
        onClick={(e) => {
          if (e.detail === 0) step(1)
        }}
        className={arrow}
      >
        <ChevronDown className="h-5 w-5" strokeWidth={1.5} aria-hidden />
      </button>
    </div>
  )
}
