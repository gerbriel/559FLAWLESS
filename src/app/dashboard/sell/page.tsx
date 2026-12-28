import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { PointOfSale } from '@/components/shared/PointOfSale'
import { isManager, isFrontDesk, type UserRole } from '@/types/database'
import { loadTillData } from '@/lib/till-data'

export const dynamic = 'force-dynamic'

export default async function SellPage({
  searchParams,
}: {
  searchParams: Promise<{ record?: string }>
}) {
  const recordId = Number((await searchParams).record) || null
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles')
    .select('role')
    .eq('id', user.id)
    .maybeSingle()

  if (!isFrontDesk((profile?.role ?? 'provider') as UserRole)) {
    redirect('/dashboard')
  }

  const till = await loadTillData(supabase)

  return (
    <div>
      <h1 className="display text-3xl">Sell</h1>
      <p className="mt-2 max-w-prose text-sm text-[var(--color-muted)]">
        Ring up a product at the counter. Stock comes off the shelf straight away and the
        sale lands on the client&rsquo;s history. Anything out of stock can be shipped from
        the Rhonda Allison store instead.
      </p>

      <p className="mt-3 max-w-prose text-sm text-[var(--color-muted)]">
        Prepaid courses are sold here too, under Packages —{' '}
        <Link
          href="/dashboard/packages"
          className="underline underline-offset-4 hover:text-[var(--color-foreground)]"
        >
          the catalogue and everyone&rsquo;s balances
        </Link>{' '}
        live on their own screen.
      </p>

      <PointOfSale
        products={till.products}
        customers={till.customers}
        taxRate={till.taxRate}
        packages={till.packages}
        services={till.services}
        canDiscount={isManager((profile?.role ?? 'provider') as UserRole)}
        timeZone={till.timeZone}
        toRecord={till.toRecord}
        recordId={recordId}
        staff={till.staff}
      />
    </div>
  )
}
