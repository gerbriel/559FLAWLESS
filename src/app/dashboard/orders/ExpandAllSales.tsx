'use client'

import { useState } from 'react'
import { ChevronsDownUp, ChevronsUpDown } from 'lucide-react'
import { Button } from '@/components/ui/button'

/**
 * Open or close every sale on the page at once. The rows are native
 * <details>, so this only flips their `open` attribute; each still opens on
 * its own with a click.
 */
export function ExpandAllSales() {
  const [open, setOpen] = useState(false)
  return (
    <Button
      variant="ghost"
      size="sm"
      className="gap-1.5 px-2"
      aria-pressed={open}
      onClick={() => {
        const next = !open
        document.querySelectorAll<HTMLDetailsElement>('details[data-sale]').forEach((d) => {
          d.open = next
        })
        setOpen(next)
      }}
    >
      {open ? (
        <ChevronsDownUp className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden />
      ) : (
        <ChevronsUpDown className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden />
      )}
      {open ? 'Collapse all' : 'Expand all'}
    </Button>
  )
}
