import { redirect } from 'next/navigation'

/**
 * Moved. The waitlist is a tab of Calendar now (/dashboard/calendar/waitlist),
 * because it is the other half of the same question: who is waiting for a time.
 * Kept as a redirect, filters and all, so bookmarks and old links still land.
 */
export default async function WaitlistMoved({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries(await searchParams)) {
    if (typeof v === 'string') params.set(k, v)
  }
  const q = params.toString()
  redirect(q ? `/dashboard/calendar/waitlist?${q}` : '/dashboard/calendar/waitlist')
}
