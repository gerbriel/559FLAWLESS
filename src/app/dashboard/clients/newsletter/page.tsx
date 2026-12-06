import { redirect } from 'next/navigation'

/**
 * Moved: this was the subscriber list under Clients. The newsletter now lives in one place, Marketing then Newsletter
 * (/dashboard/marketing/newsletter): the composer, what went out, and the list.
 * Kept as a redirect so bookmarks still land.
 */
export default function Moved() {
  redirect('/dashboard/marketing/newsletter')
}
