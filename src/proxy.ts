import { NextResponse, type NextRequest } from 'next/server'
import { updateSession } from '@/lib/supabase/proxy'

/**
 * Runs before every matched request: refreshes the Supabase session cookie and
 * gates /account and /dashboard.
 *
 * Named `proxy`, not `middleware` — Next 16 renamed the file convention. The
 * guards here are a first line of defence for redirects only; the real boundary
 * is RLS in the database, plus the explicit checks in each layout.
 */
export async function proxy(request: NextRequest) {
  if (request.nextUrl.pathname === '/') return homeForSignedIn(request)
  return await updateSession(request)
}

/**
 * Someone already signed in who ARRIVES at the site (types the address, opens
 * a bookmark, follows a link from elsewhere) goes straight to their own area
 * rather than the marketing home page. /account decides the rest: a client's
 * account, the dashboard for staff, or sign-in if the cookie has gone stale.
 *
 * Deliberately cheap and deliberately narrow:
 *   - it only looks for the auth cookie; no round trip to Supabase, so an
 *     anonymous visitor's home page costs nothing extra and stays cached;
 *   - only a real arrival. A click on the logo from inside the site
 *     (Sec-Fetch-Site: same-origin), a client-side navigation or a prefetch is
 *     left alone, so the home page is still one click away for anyone;
 *   - `/?home` always shows the home page.
 */
function homeForSignedIn(request: NextRequest) {
  const h = request.headers
  const arriving =
    request.method === 'GET' &&
    !request.nextUrl.searchParams.has('home') &&
    !h.has('rsc') &&
    !h.has('next-router-prefetch') &&
    h.get('purpose') !== 'prefetch' &&
    h.get('sec-fetch-dest') === 'document' &&
    ['none', 'cross-site'].includes(h.get('sec-fetch-site') ?? '')
  const signedIn = request.cookies
    .getAll()
    .some((c) => c.name.startsWith('sb-') && c.name.includes('-auth-token') && c.value.length > 0)
  if (arriving && signedIn) {
    return NextResponse.redirect(new URL('/account', request.url))
  }
  return NextResponse.next()
}

export const config = {
  /*
   * Only the routes that actually need a session.
   *
   * The Supabase SSR guide suggests matching everything so the auth cookie
   * refreshes on any navigation — but that costs a round-trip to Supabase on
   * every request, and most of this site is a public marketing page an
   * anonymous visitor is reading. Matching everything made each of those pages
   * wait on an auth check that could not change what it rendered.
   *
   * The token still refreshes whenever someone touches an authenticated area,
   * which is the only place a stale one would matter.
   */
  matcher: [
    // The home page alone, for homeForSignedIn above: a cookie check, no
    // session refresh.
    '/',
    '/account/:path*',
    '/dashboard/:path*',
    '/login',
    '/signup',
    '/auth/:path*',
  ],
}
