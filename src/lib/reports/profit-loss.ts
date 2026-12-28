// 559 Flawless — profit and loss.
//
// The figures already existed, at the bottom of the Expenses report among its
// notes. This is the same arithmetic (033's profit_summary() and
// expense_totals(), nothing re-derived here) laid out as the statement an
// owner reads: revenue, cost of goods, gross profit, running costs, net.
//
// Gross profit = revenue less the cost of the products sold.
// Net profit   = gross profit less operating expenses.
// Stock bought is shown beside them and never subtracted: its cost is already
// in cost of goods, bottle by bottle, as each one sells.

import {
  ratioToPercent,
  type ReportModule,
  type ReportResult,
  type ReportRow,
} from '@/lib/reports/types'
import { addDaysToDateKey, addMonthsToDateKey } from '@/lib/time'
import { formatMoney } from '@/lib/utils'

/** More months than this and the by-month tables are left out. */
const MAX_MONTHS = 24

/** The calendar months a range touches, each clipped to the range. */
function monthsIn(from: string, to: string): { label: string; from: string; to: string }[] {
  const out: { label: string; from: string; to: string }[] = []
  let start = `${from.slice(0, 7)}-01`
  while (start <= to && out.length <= MAX_MONTHS) {
    const next = addMonthsToDateKey(start, 1)
    const end = addDaysToDateKey(next, -1)
    const [y, m] = start.split('-').map(Number)
    out.push({
      label: new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', {
        timeZone: 'UTC',
        month: 'short',
        year: 'numeric',
      }),
      from: start < from ? from : start,
      to: end > to ? to : end,
    })
    start = next
  }
  return out
}

const pct = (part: number, whole: number) => {
  const value = ratioToPercent(part, whole)
  return value === null ? null : Math.round(value * 10) / 10
}

export const profitLossReport: ReportModule = {
  key: 'profit-loss',
  title: 'Profit and loss',
  description:
    'Revenue, cost of goods, gross profit, running costs and net profit for a period, with each month beside it.',
  minRole: 'manager',
  filters: ['dateRange'],

  async run(ctx): Promise<ReportResult> {
    const db = ctx.supabase
    const [profitResult, totalsResult] = await Promise.all([
      db.rpc('profit_summary', { p_from: ctx.from, p_to: ctx.to }),
      db.rpc('expense_totals', { p_from: ctx.from, p_to: ctx.to }),
    ])
    if (profitResult.error) throw new Error(profitResult.error.message)
    if (totalsResult.error) throw new Error(totalsResult.error.message)

    const p = (profitResult.data ?? [])[0] ?? null
    const columns: ReportResult['columns'] = [
      { key: 'line', label: 'Line', align: 'left', format: 'text' },
      { key: 'amount', label: 'Amount', align: 'right', format: 'money' },
      { key: 'share', label: '% of revenue', align: 'right', format: 'percent' },
    ]
    if (!p) {
      // Both functions answer only a manager, with no rows for anyone else.
      return { columns, rows: [], notes: ['Profit figures are for managers and up.'] }
    }

    const services = Number(p.service_revenue_cents)
    const products = Number(p.product_revenue_cents)
    const revenue = services + products
    const cogs = Number(p.cogs_cents)
    const gross = Number(p.gross_margin_cents)
    const operating = Number(p.operating_expense_cents)
    const net = Number(p.net_cents)
    const stockBought = Number(p.stock_purchase_cents)

    const line = (label: string, cents: number): ReportRow => ({
      line: label,
      amount: cents,
      share: pct(cents, revenue),
    })

    const operatingLines = (totalsResult.data ?? [])
      .filter((t) => !t.is_cogs && Number(t.total_cents) !== 0)
      .sort((a, b) => Number(b.total_cents) - Number(a.total_cents))
      .map((t) => line(`· ${t.category_name}`, -Number(t.total_cents)))

    const rows: ReportRow[] = [
      line('Treatments', services),
      line('Products, before sales tax', products),
      line('REVENUE', revenue),
      line('Cost of the products sold', -cogs),
      line('GROSS PROFIT', gross),
      ...operatingLines,
      line('Operating expenses', -operating),
      line('NET PROFIT', net),
    ]

    // Month by month, the same function asked once per month.
    const months = monthsIn(ctx.from, ctx.to)
    const sections: NonNullable<ReportResult['sections']> = []
    if (months.length > 1 && months.length <= MAX_MONTHS) {
      const monthly = await Promise.all(
        months.map(async (m) => {
          const { data } = await db.rpc('profit_summary', { p_from: m.from, p_to: m.to })
          return { month: m, p: (data ?? [])[0] ?? null }
        })
      )
      const table = (pick: (s: NonNullable<typeof p>) => number) =>
        monthly.map(({ month, p: s }) => {
          const monthRevenue = s ? Number(s.service_revenue_cents) + Number(s.product_revenue_cents) : 0
          const cents = s ? pick(s) : 0
          return { line: month.label, amount: cents, share: pct(cents, monthRevenue) }
        })
      sections.push(
        { title: 'Revenue by month', rows: table((s) => Number(s.service_revenue_cents) + Number(s.product_revenue_cents)) },
        { title: 'Gross profit by month', rows: table((s) => Number(s.gross_margin_cents)) },
        { title: 'Net profit by month', rows: table((s) => Number(s.net_cents)) }
      )
    }

    const margin = (cents: number) => {
      const value = pct(cents, revenue)
      return value === null ? 'No revenue yet' : `${value.toFixed(1)}%`
    }

    return {
      columns,
      rows,
      summary: [
        { label: 'Revenue', value: formatMoney(revenue) },
        { label: 'Gross profit', value: formatMoney(gross) },
        { label: 'Net profit', value: formatMoney(net), tone: net < 0 ? 'warn' : 'good' },
        { label: 'Net margin', value: margin(net) },
      ],
      sections,
      notes: [
        'Gross profit is revenue less what the products sold cost you. Net profit is gross profit less operating expenses (rent, supplies, fees and the rest entered under Expenses).',
        'Net profit is only as complete as Expenses. A cost that was never entered there, such as card processing fees or wages, is not taken off.',
        'Cost of the products sold uses each product\'s Cost in Inventory. A product with no cost set counts as costing nothing, which overstates gross profit.',
        `Stock bought in this period came to ${formatMoney(stockBought)}. It is not subtracted here, because the cost of each bottle is counted when it sells.`,
        'Treatments count when the visit is completed, whether or not it has been paid in full yet. Products count when the order is paid. Sales tax collected and tips are not revenue and are left out.',
        'Back-bar products used in treatments are not in cost of goods. They only count if the purchase was entered as an operating expense.',
      ],
    }
  },
}
