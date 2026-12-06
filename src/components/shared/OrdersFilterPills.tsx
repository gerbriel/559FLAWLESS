'use client'

import { useRouter } from 'next/navigation'
import { FilterPills, type PillOption } from '@/components/ui/dashboard-client'

/**
 * The sales list's filter. The page stays a Server Component and reads the
 * filter from `?view=`, so a pill is a navigation: shareable, refreshable and
 * back-buttonable, and the old tab links still land somewhere sensible.
 */
export function OrdersFilterPills({ options, value }: { options: PillOption[]; value: string }) {
  const router = useRouter()
  return (
    <FilterPills
      label="Filter sales"
      options={options}
      value={value}
      onChange={(next) =>
        router.push(next === 'all' ? '/dashboard/orders' : `/dashboard/orders?view=${next}`)
      }
      className="max-sm:[&>button]:min-h-11"
    />
  )
}
