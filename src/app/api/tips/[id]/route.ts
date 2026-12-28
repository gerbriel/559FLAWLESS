import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { logError } from '@/lib/log-error'
import { isManager } from '@/types/database'

export const dynamic = 'force-dynamic'

/**
 * Correct a tip entered by mistake (100): say who it was really for, or remove
 * it. Manager and up. The tips book is written by the service role only, so
 * this checks the caller and then writes with the admin client.
 *
 * Removing a tip changes the book, never the money: a card tip removed here
 * was still charged, and is refunded in Stripe if it should not have been.
 */
async function managerOrResponse() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { response: NextResponse.json({ error: 'unauthorized' }, { status: 401 }) }
  const { data: me } = await supabase
    .from('profiles')
    .select('role, suspended_at')
    .eq('id', user.id)
    .maybeSingle()
  if (!me || me.suspended_at || !isManager(me.role)) {
    return { response: NextResponse.json({ error: 'forbidden', message: 'Only a manager can change a tip.' }, { status: 403 }) }
  }
  return { userId: user.id }
}

function tipId(raw: string): number | null {
  const id = Number(raw)
  return Number.isInteger(id) && id > 0 ? id : null
}

const PatchSchema = z.object({ providerId: z.string().uuid() })

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const who = await managerOrResponse()
  if ('response' in who) return who.response
  const id = tipId((await params).id)
  const parsed = PatchSchema.safeParse(await request.json().catch(() => null))
  if (!id || !parsed.success) {
    return NextResponse.json({ error: 'invalid_request', message: 'Pick who the tip is for.' }, { status: 400 })
  }

  const admin = createAdminClient()
  const { data: earner } = await admin
    .from('profiles')
    .select('id, role, suspended_at')
    .eq('id', parsed.data.providerId)
    .maybeSingle()
  if (!earner || earner.role === 'client' || earner.suspended_at) {
    return NextResponse.json(
      { error: 'invalid_request', message: 'Pick a current staff member for the tip.' },
      { status: 400 }
    )
  }

  const { data, error } = await admin.from('tips').update({ provider_id: earner.id }).eq('id', id).select('id')
  if (error) {
    void logError('tips', error.message, { step: 'reassign', tip_id: id })
    return NextResponse.json({ error: 'failed', message: 'Could not change that tip.' }, { status: 500 })
  }
  if (!data || data.length === 0) {
    return NextResponse.json({ error: 'not_found', message: 'That tip is no longer there.' }, { status: 404 })
  }
  return NextResponse.json({ ok: true })
}

export async function DELETE(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const who = await managerOrResponse()
  if ('response' in who) return who.response
  const id = tipId((await params).id)
  if (!id) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })

  const admin = createAdminClient()
  const { data, error } = await admin.from('tips').delete().eq('id', id).select('id, amount_cents, method')
  if (error) {
    void logError('tips', error.message, { step: 'remove', tip_id: id })
    return NextResponse.json({ error: 'failed', message: 'Could not remove that tip.' }, { status: 500 })
  }
  if (!data || data.length === 0) {
    return NextResponse.json({ error: 'not_found', message: 'That tip is no longer there.' }, { status: 404 })
  }
  return NextResponse.json({ ok: true })
}
