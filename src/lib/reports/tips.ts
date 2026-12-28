// 559 Flawless — tips.
//
// Tips live on their own book (public.tips, migration 100): they are not
// revenue, are never taxed and never touch orders or payments. This is the
// one report that reads them, so the sales reports stay what the studio sold.

import {
  rangeToInstants,
  type ReportModule,
  type ReportResult,
  type ReportRow,
} from '@/lib/reports/types'
import { dateKeyInTimeZone } from '@/lib/time'
import { formatMoney } from '@/lib/utils'

const METHOD_LABELS: Record<string, string> = {
  cash: 'Cash',
  card: 'Card',
  apple_pay: 'Apple Pay',
  zelle: 'Zelle',
  paypal: 'PayPal',
  venmo: 'Venmo',
  cashapp: 'Cash App',
  other: 'Other',
}

type Person = { first_name: string | null; last_name: string | null } | null

const fullName = (p: Person, fallback: string) =>
  p ? `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim() || fallback : fallback

export const tipsReport: ReportModule = {
  key: 'tips',
  title: 'Tips',
  description: 'Every tip taken at the till, who earned it and how it was paid. Not part of sales.',
  // Front desk reads every tip (RLS); a provider would only ever see their own.
  minRole: 'front_desk',
  filters: ['dateRange', 'provider'],

  async run(ctx): Promise<ReportResult> {
    const { startIso, endIso } = rangeToInstants(ctx.from, ctx.to, ctx.timeZone)

    let query = ctx.supabase
      .from('tips')
      .select(
        'id, amount_cents, method, received_at, guest_name, provider_id, provider:profiles!tips_provider_id_fkey(first_name, last_name), client:profiles!tips_client_id_fkey(first_name, last_name), orders(order_number)'
      )
      .gte('received_at', startIso)
      .lt('received_at', endIso)
      .order('received_at', { ascending: false })
      .limit(2000)
    if (ctx.providerId) query = query.eq('provider_id', ctx.providerId)

    const { data, error } = await query
    if (error) {
      return {
        columns: [],
        rows: [],
        notes: ['Tips could not be read. If this is new, migration 100 may not have been run yet.'],
      }
    }

    const tips = data ?? []
    const perPerson = new Map<string, { name: string; cents: number; count: number }>()
    const perMethod = new Map<string, number>()
    let total = 0

    const rows: ReportRow[] = tips.map((t) => {
      const earner = fullName(t.provider as Person, 'Not assigned')
      const key = t.provider_id ?? 'none'
      const person = perPerson.get(key) ?? { name: earner, cents: 0, count: 0 }
      person.cents += t.amount_cents
      person.count += 1
      perPerson.set(key, person)
      perMethod.set(t.method, (perMethod.get(t.method) ?? 0) + t.amount_cents)
      total += t.amount_cents
      return {
        date: dateKeyInTimeZone(new Date(t.received_at), ctx.timeZone),
        earner,
        client: fullName(t.client as Person, t.guest_name ?? 'Walk-in'),
        method: METHOD_LABELS[t.method] ?? t.method,
        sale: (t.orders as { order_number: string | null } | null)?.order_number ?? '',
        amount: t.amount_cents,
      }
    })

    const people = [...perPerson.values()].sort((a, b) => b.cents - a.cents)
    const cash = perMethod.get('cash') ?? 0

    return {
      columns: [
        { key: 'date', label: 'Date', format: 'date' },
        { key: 'earner', label: 'Tip for' },
        { key: 'client', label: 'Client' },
        { key: 'method', label: 'Paid by' },
        { key: 'sale', label: 'Sale' },
        { key: 'amount', label: 'Tip', format: 'money', total: 'sum' },
      ],
      rows,
      summary: [
        { label: 'Tips', value: formatMoney(total) },
        { label: 'Count', value: String(tips.length) },
        { label: 'In cash', value: formatMoney(cash) },
        { label: 'By card and other', value: formatMoney(total - cash) },
        ...people.slice(0, 4).map((p) => ({ label: p.name, value: formatMoney(p.cents) })),
      ],
      notes: [
        'Tips are kept apart from sales: they are not in the Sales, Sales tax or Commissions reports.',
        'A card tip appears once Stripe confirms the payment. Card tips reach the bank with the sale, less the card fee.',
      ],
    }
  },
}
