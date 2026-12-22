import { useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import type { Overview } from '../api'
import { BarList, ColumnChart, Legend, LineChart } from '../components/Charts'
import { Card, PageHeader, useEditor } from '../components/Layout'
import { TxRow } from '../components/TxList'
import { fmtDate, fmtMonth, money, monthEnd, periods, useApi } from '../lib'

function Tile({ label, value, foot, to }: { label: string; value: string; foot?: React.ReactNode; to?: string }) {
  const body = (
    <>
      <div className="text-xs text-ink-2">{label}</div>
      <div className="num mt-1 text-[22px] font-semibold tracking-tight">{value}</div>
      {foot && <div className="mt-1 text-xs text-ink-3">{foot}</div>}
    </>
  )
  return to ? (
    <Link to={to} className="card block p-4 transition hover:shadow-[0_0_0_1px_var(--axis)]">
      {body}
    </Link>
  ) : (
    <div className="card p-4">{body}</div>
  )
}

const RANGES = [
  { key: '1y', label: '1Y', months: 12 },
  { key: '2y', label: '2Y', months: 24 },
  { key: 'all', label: 'All', months: 9999 },
]

export default function Dashboard() {
  const ps = periods()
  const [pk, setPk] = useState('30d')
  const p = ps.find((x) => x.key === pk)!
  const { data, error } = useApiOverview(p.start, p.end)
  const [range, setRange] = useState('2y')
  const nav = useNavigate()
  const edit = useEditor()

  const nw = useMemo(() => {
    if (!data) return []
    const months = RANGES.find((r) => r.key === range)!.months
    const s = data.netWorthSeries
    return s.slice(Math.max(0, s.length - months - 1)).map((d) => ({ x: d.date, y: d.netWorth }))
  }, [data, range])

  if (error) return <div className="p-8 text-bad">{error}</div>
  if (!data) return <div className="p-8 text-ink-3">Loading…</div>
  const t = data.tiles
  const quick = Object.fromEntries(data.accountsQuick.map((a) => [a.path, a.guid]))
  const spending = data.spending
  const cats = spending.children.map((c) => ({ key: c.guid, name: c.name, value: c.total }))
  if (spending.own) {
    cats.push({ key: spending.guid, name: `${spending.name} (direct)`, value: spending.own })
    cats.sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
  }
  // Refunds reduce net spending, but shares are of all positive categories, not just the top eight.
  const positiveTotal = cats.reduce((sum, c) => sum + Math.max(0, c.value), 0)
  const shown = cats.slice(0, 8)
  const limitNote = shown.length < cats.length ? ` · Top ${shown.length}` : ''

  return (
    <>
      <PageHeader title="Overview" sub={`Demo book · ${fmtDate(data.today)}`} />
      <div className="space-y-4 px-4 md:px-8">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
          <Tile
            label="Net worth"
            value={money(t.netWorth, { whole: true })}
            foot={<span className={t.netWorthChange30d >= 0 ? 'text-good' : 'text-bad'}>{t.netWorthChange30d >= 0 ? '▲' : '▼'} {money(Math.abs(t.netWorthChange30d), { whole: true })} in 30 days</span>}
            to="/reports?tab=balance"
          />
          <Tile label="Available cash" value={money(t.cash)} foot="Everyday account" to={quick['Assets:Bank Accounts:Everyday'] ? `/accounts/${quick['Assets:Bank Accounts:Everyday']}` : undefined} />
          <Tile label="Reserve" value={money(t.offset)} foot={t.offsetInterest ? `${money(t.offsetInterest)} interest` : 'Savings balance'} to={quick['Assets:Reserve'] ? `/accounts/${quick['Assets:Reserve']}` : undefined} />
          <Tile label="Outstanding" value={money(t.owedToYou)} foot="Reimbursements" to={data.receivableAccount ? `/accounts/${data.receivableAccount}` : undefined} />
          <Tile label="Equipment loan" value={money(t.loan, { whole: true })} foot="Principal due" to={quick['Liabilities:Loans:Equipment loan'] ? `/accounts/${quick['Liabilities:Loans:Equipment loan']}` : undefined} />
          <Tile label="Equipment" value={money(t.equipment, { whole: true })} foot="Fixed assets" />
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <Card
            title="Net worth"
            sub="What you own minus what you owe, at each month end"
            action={
              <div className="seg">
                {RANGES.map((r) => (
                  <button key={r.key} aria-pressed={range === r.key} onClick={() => setRange(r.key)}>
                    {r.label}
                  </button>
                ))}
              </div>
            }
          >
            <LineChart data={nw} label="Net worth over time" height={240} />
          </Card>

          <Card
            title="Spending by category"
            sub={`${p.label} · ${money(spending.total)} total (excluding resale and equipment)${limitNote}`}
            action={
              <select className="input w-auto py-1 text-xs" value={pk} onChange={(e) => setPk(e.target.value)}>
                {ps.map((x) => (
                  <option key={x.key} value={x.key}>
                    {x.label}
                  </option>
                ))}
              </select>
            }
          >
            {cats.length ? (
              <BarList
                items={shown}
                positiveTotal={positiveTotal}
                onSelect={(g) => nav(g === spending.guid
                  ? `/accounts/${g}?period=${pk}`
                  : `/reports?tab=spending&period=${pk}&focus=${g}`)}
              />
            ) : (
              <p className="py-8 text-center text-sm text-ink-3">No spending in this period.</p>
            )}
          </Card>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <Card
            title="Money in and out"
            sub="Each month, last 12 months. Doesn't count resale, equipment or borrowing."
            action={
              <Legend
                items={[
                  { name: 'Earned', color: 'var(--s1)' },
                  { name: 'Spent', color: 'var(--s2)' },
                ]}
              />
            }
          >
            <ColumnChart
              label="Income and spending by month"
              series={[
                { name: 'Earned', color: 'var(--s1)' },
                { name: 'Spent', color: 'var(--s2)' },
              ]}
              data={data.monthly.map((m) => ({ key: m.month, label: fmtMonth(m.month), values: [m.income, m.spending] }))}
              onSelect={(m) => nav(`/transactions?start=${m}-01&end=${monthEnd(m + '-01')}`)}
            />
          </Card>

          <Card
            title="Recent transactions"
            action={
              <Link to="/transactions" className="text-xs text-accent hover:underline">
                See all
              </Link>
            }
          >
            <ul className="-mx-2">
              {data.recent.slice(0, 8).map((tx) => (
                <TxRow key={tx.guid} tx={tx} onClick={() => edit({ tx: tx.guid })} />
              ))}
            </ul>
          </Card>
        </div>
      </div>
    </>
  )
}

function useApiOverview(start: string, end: string) {
  return useApi<Overview>(`/api/overview?start=${start}&end=${end}`)
}
