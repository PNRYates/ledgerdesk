import { useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import type { CatNode, Monthly, Overview } from '../api'
import { ColumnChart, Legend, LineChart } from '../components/Charts'
import { Card, PageHeader } from '../components/Layout'
import { fmtDate, fmtMonth, money, monthEnd, monthStart, periods, todayISO, useApi } from '../lib'

const TABS = [
  { key: 'spending', label: 'Spending' },
  { key: 'income', label: 'Income' },
  { key: 'flows', label: 'In vs out' },
  { key: 'balance', label: 'Net worth' },
]

export default function Reports() {
  const [sp, setSp] = useSearchParams()
  const tab = sp.get('tab') ?? 'spending'
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(sp)
    n.set(k, v)
    setSp(n, { replace: true })
  }
  return (
    <>
      <PageHeader title="Reports">
        <div className="seg">
          {TABS.map((t) => (
            <button key={t.key} aria-pressed={tab === t.key} onClick={() => set('tab', t.key)}>
              {t.label}
            </button>
          ))}
        </div>
      </PageHeader>
      <div className="space-y-4 px-4 md:px-8">
        {(tab === 'spending' || tab === 'income') && <CategoryReport root={tab === 'spending' ? 'Expenses' : 'Income'} />}
        {tab === 'flows' && <FlowsReport />}
        {tab === 'balance' && <BalanceReport />}
      </div>
    </>
  )
}

function CategoryReport({ root }: { root: string }) {
  const [sp, setSp] = useSearchParams()
  const ps = periods()
  const pk = sp.get('period') ?? '30d'
  const p = ps.find((x) => x.key === pk) ?? ps[0]
  const focus = sp.get('focus')
  const { data } = useApi<CatNode>(`/api/report/categories?root=${root}&start=${p.start}&end=${p.end}`)
  const [open, setOpen] = useState<Record<string, boolean>>(() => (focus ? { [focus]: true } : {}))
  const nav = useNavigate()

  const rows = (n: CatNode, depth: number, max: number): React.ReactNode[] => {
    const isOpen = open[n.guid]
    const out: React.ReactNode[] = [
      <div key={n.guid} className={`grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 border-t border-line py-2 pr-3 ${focus === n.guid ? 'bg-hov' : ''}`} style={{ paddingLeft: `${0.75 + depth * 1.1}rem` }}>
        <span className="flex min-w-0 items-center gap-1">
          {n.children.length ? (
            <button className="flex h-5 w-5 items-center justify-center rounded text-ink-3 hover:bg-hov" onClick={() => setOpen({ ...open, [n.guid]: !isOpen })} aria-label="Expand">
              <span className={`text-[10px] transition ${isOpen ? 'rotate-90' : ''}`}>▶</span>
            </button>
          ) : (
            <span className="w-5" />
          )}
          <button className="truncate text-left text-sm hover:underline" onClick={() => nav(`/accounts/${n.guid}?period=${pk}${n.children.length ? '&sub=1' : ''}`)}>
            {n.name}
          </button>
        </span>
        <span className="num text-sm font-medium">{money(n.total)}</span>
        <span className="col-span-2 mt-1 block h-1.5 pl-6">
          <span className="block h-1.5 rounded-r-[4px]" style={{ width: `${Math.max(0.5, (Math.abs(n.total) / max) * 100)}%`, background: depth === 0 ? 'var(--s1)' : 'var(--axis)' }} />
        </span>
      </div>,
    ]
    if (isOpen) n.children.forEach((c) => out.push(...rows(c, depth + 1, max)))
    return out
  }

  const max = Math.max(1, ...(data?.children.map((c) => Math.abs(c.total)) ?? [1]))
  return (
    <Card
      title={`${root === 'Expenses' ? 'Spending' : 'Income'} by category`}
      sub={data ? `${fmtDate(p.start === '2000-01-01' ? '2023-08-01' : p.start)} – ${fmtDate(p.end)} · ${money(data.total)} total` : ''}
      action={
        <select
          className="input w-auto py-1 text-xs"
          value={pk}
          onChange={(e) => {
            const n = new URLSearchParams(sp)
            n.set('period', e.target.value)
            n.delete('focus')
            setSp(n, { replace: true })
          }}
        >
          {ps.map((x) => (
            <option key={x.key} value={x.key}>
              {x.label}
            </option>
          ))}
        </select>
      }
    >
      <div className="-mx-4 md:-mx-5">{data?.children.flatMap((c) => rows(c, 0, max))}</div>
      {data && !data.children.length && <p className="py-6 text-center text-sm text-ink-3">Nothing in this period.</p>}
    </Card>
  )
}

function FlowsReport() {
  const today = todayISO()
  const [months, setMonths] = useState(12)
  const [everyday, setEveryday] = useState(true)
  const start = monthStart(today, months - 1)
  const { data } = useApi<Monthly[]>(`/api/report/flows?start=${start}&end=${today}&everyday=${everyday}`)
  const nav = useNavigate()
  const tot = useMemo(() => (data ?? []).reduce((a, m) => ({ i: a.i + m.income, s: a.s + m.spending }), { i: 0, s: 0 }), [data])
  const series = [
    { name: 'Earned', color: 'var(--s1)' },
    { name: 'Spent', color: 'var(--s2)' },
  ]
  return (
    <>
      <Card
        title="Money in vs out"
        sub={everyday ? "Everyday only: leaves out resale and equipment" : 'Everything, including resale and equipment'}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-xs text-ink-2">
              <input type="checkbox" checked={everyday} onChange={(e) => setEveryday(e.target.checked)} /> Everyday only
            </label>
            <div className="seg">
              {[6, 12, 24, 36].map((m) => (
                <button key={m} aria-pressed={months === m} onClick={() => setMonths(m)}>
                  {m}m
                </button>
              ))}
            </div>
          </div>
        }
      >
        <div className="mb-2">
          <Legend items={series} />
        </div>
        {data && (
          <ColumnChart
            label="Income and spending by month"
            series={series}
            height={260}
            data={data.map((m) => ({ key: m.month, label: fmtMonth(m.month), values: [m.income, m.spending] }))}
            onSelect={(m) => nav(`/transactions?start=${m}-01&end=${monthEnd(m + '-01')}`)}
          />
        )}
      </Card>
      <Card title="Table">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-ink-2">
                <th className="py-2 font-medium">Month</th>
                <th className="py-2 text-right font-medium">Earned</th>
                <th className="py-2 text-right font-medium">Spent</th>
                <th className="py-2 text-right font-medium">Difference</th>
              </tr>
            </thead>
            <tbody>
              {[...(data ?? [])].reverse().map((m) => (
                <tr key={m.month} className="border-t border-line">
                  <td className="py-1.5">{fmtMonth(m.month, true)}</td>
                  <td className="num py-1.5 text-right">{money(m.income)}</td>
                  <td className="num py-1.5 text-right">{money(m.spending)}</td>
                  <td className={`num py-1.5 text-right ${m.income - m.spending < 0 ? 'text-bad' : 'text-good'}`}>{money(m.income - m.spending, { sign: true })}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-line font-medium">
                <td className="py-2">Total</td>
                <td className="num py-2 text-right">{money(tot.i)}</td>
                <td className="num py-2 text-right">{money(tot.s)}</td>
                <td className="num py-2 text-right">{money(tot.i - tot.s, { sign: true })}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </Card>
    </>
  )
}

type BS = { date: string; netWorth: number; assets: Node[]; liabilities: Node[] }
type Node = { guid: string; name: string; path: string; total: number; children: Node[] }

function BalanceReport() {
  const [on, setOn] = useState(todayISO())
  const { data } = useApi<BS>(`/api/report/balance-sheet?on=${on}`)
  const { data: ov } = useApi<Overview>(`/api/overview`)
  const tree = (n: Node, depth: number): React.ReactNode[] => [
    <tr key={n.guid} className="border-t border-line">
      <td className="py-1.5" style={{ paddingLeft: `${depth * 1.1}rem` }}>
        <Link to={`/accounts/${n.guid}`} className={`hover:underline ${depth === 0 ? 'font-medium' : ''}`}>
          {n.name}
        </Link>
      </td>
      <td className={`num py-1.5 text-right ${depth === 0 ? 'font-medium' : ''}`}>{money(n.total)}</td>
    </tr>,
    ...n.children.flatMap((c) => tree(c, depth + 1)),
  ]
  return (
    <>
      {ov && (
        <Card title="Net worth over time" sub="At each month end">
          <LineChart height={260} label="Net worth" data={ov.netWorthSeries.map((d) => ({ x: d.date, y: d.netWorth }))} />
        </Card>
      )}
      <Card
        title="Balance sheet"
        sub="What you own and owe on a date"
        action={<input type="date" className="input w-auto py-1 text-xs" value={on} onChange={(e) => e.target.value && setOn(e.target.value)} />}
      >
        {data && (
          <table className="w-full text-sm">
            <tbody>
              <tr>
                <td className="pb-1 pt-2 text-xs font-semibold uppercase tracking-wide text-ink-2" colSpan={2}>
                  Own
                </td>
              </tr>
              {data.assets.flatMap((n) => tree(n, 0))}
              <tr>
                <td className="pb-1 pt-5 text-xs font-semibold uppercase tracking-wide text-ink-2" colSpan={2}>
                  Owe
                </td>
              </tr>
              {data.liabilities.flatMap((n) => tree(n, 0))}
              <tr className="border-t-2 border-axis">
                <td className="py-2.5 font-semibold">Net worth</td>
                <td className="num py-2.5 text-right font-semibold">{money(data.netWorth)}</td>
              </tr>
            </tbody>
          </table>
        )}
      </Card>
    </>
  )
}
