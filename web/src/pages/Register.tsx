import { useMemo, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import type { Register as Reg } from '../api'
import { AccountModal } from '../components/AccountModal'
import { ColumnChart, LineChart } from '../components/Charts'
import { Card, PageHeader, useEditor } from '../components/Layout'
import { fmtDate, fmtMonth, leaf, money, periods, useApi } from '../lib'

const FLOW_TYPES = new Set(['INCOME', 'EXPENSE'])
const REC: Record<string, string> = { n: '', c: 'c', y: 'R', f: 'f', v: 'v' }

export default function Register() {
  const { guid = '' } = useParams()
  const [sp, setSp] = useSearchParams()
  const sub = sp.get('sub') === '1'
  const { data, error } = useApi<Reg>(`/api/register/${guid}${sub ? '?sub=true' : ''}`)
  const { data: monthly } = useApi<{ month: string; change: number; balance: number }[]>(`/api/report/account-monthly/${guid}?months=24`)
  const [q, setQ] = useState('')
  const [pk, setPk] = useState(sp.get('period') ?? 'all')
  const [newestFirst, setNewestFirst] = useState(true)
  const [editing, setEditing] = useState(false)
  const edit = useEditor()
  const ps = periods()
  const p = ps.find((x) => x.key === pk) ?? ps[ps.length - 1]

  const rows = useMemo(() => {
    if (!data) return []
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean)
    const out = data.rows.filter((r) => {
      if (r.date < p.start || r.date > p.end) return false
      if (!terms.length) return true
      const hay = `${r.description} ${r.memo} ${r.notes} ${r.num} ${r.transfer.path} ${Math.abs(r.amount).toFixed(2)}`.toLowerCase()
      return terms.every((t) => hay.includes(t))
    })
    return newestFirst ? out.reverse() : out
  }, [data, q, p, newestFirst])

  if (error) return <div className="p-8 text-bad">{error}</div>
  if (!data) return <div className="p-8 text-ink-3">Loading…</div>
  const a = data.account
  const isFlow = FLOW_TYPES.has(a.type)
  const totalIn = rows.reduce((s, r) => s + (r.debit ?? 0), 0)
  const totalOut = rows.reduce((s, r) => s + (r.credit ?? 0), 0)
  const filtered = q || pk !== 'all'
  const net = rows.reduce((s, r) => s + r.amount, 0)

  return (
    <>
      <PageHeader
        title={a.name}
        sub={
          <span className="flex flex-wrap items-center gap-1">
            <Link to="/accounts" className="hover:underline">
              Accounts
            </Link>
            {a.parents.map((x) => (
              <span key={x.guid}>
                {' '}
                ›{' '}
                <Link to={`/accounts/${x.guid}`} className="hover:underline">
                  {x.name}
                </Link>
              </span>
            ))}
            {a.description && <span className="hidden text-ink-3 sm:inline"> · {a.description}</span>}
          </span>
        }
      >
        <div className="mr-2 text-right">
          <div className="text-xs text-ink-2">Balance{sub ? ' incl. sub-accounts' : ''}</div>
          <div className="num text-xl font-semibold">{money(a.balance)}</div>
        </div>
        <button className="btn" onClick={() => setEditing(true)}>
          Edit account
        </button>
        {!a.placeholder && !a.units && (
          <button className="btn btn-primary" onClick={() => edit({ tx: null, account: a.guid })}>
            + New
          </button>
        )}
      </PageHeader>

      <div className="space-y-4 px-4 md:px-8">
        {monthly && monthly.some((m) => m.change || m.balance) && (
          <Card title={isFlow ? 'Each month' : 'Balance over time'} sub="Last 24 months">
            {isFlow ? (
              <ColumnChart
                height={150}
                label={`${a.name} by month`}
                series={[{ name: a.name, color: 'var(--s1)' }]}
                data={monthly.map((m) => ({ key: m.month, label: fmtMonth(m.month), values: [m.change] }))}
              />
            ) : (
              <LineChart height={150} label={`${a.name} balance`} data={monthly.map((m) => ({ x: `${m.month}-28`, y: m.balance }))} />
            )}
          </Card>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <input className="input max-w-xs" placeholder="Filter: words, amounts, accounts…" value={q} onChange={(e) => setQ(e.target.value)} />
          <select className="input w-auto" value={pk} onChange={(e) => setPk(e.target.value)}>
            {ps.map((x) => (
              <option key={x.key} value={x.key}>
                {x.label}
              </option>
            ))}
          </select>
          <div className="seg">
            <button aria-pressed={newestFirst} onClick={() => setNewestFirst(true)}>
              Newest first
            </button>
            <button aria-pressed={!newestFirst} onClick={() => setNewestFirst(false)}>
              Oldest first
            </button>
          </div>
          {a.children > 0 && (
            <label className="flex items-center gap-1.5 text-sm text-ink-2">
              <input
                type="checkbox"
                checked={sub}
                onChange={(e) => {
                  const n = new URLSearchParams(sp)
                  if (e.target.checked) n.set('sub', '1')
                  else n.delete('sub')
                  setSp(n, { replace: true })
                }}
              />
              Include sub-accounts
            </label>
          )}
          <span className="ml-auto text-xs text-ink-3">{rows.length} transactions</span>
        </div>

        <ul className="card divide-y divide-line sm:hidden">
          {rows.map((r) => (
            <li key={r.split}>
              <button className="grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-3 px-4 py-2.5 text-left" onClick={() => edit({ tx: r.tx })}>
                <span className="min-w-0">
                  <span className="block truncate text-sm">{r.description}</span>
                  <span className="block truncate text-xs text-ink-3">
                    {fmtDate(r.date, { year: false })} · {r.transfer.guid ? leaf(r.transfer.path) : r.transfer.path}
                  </span>
                </span>
                <span className="text-right">
                  <span className={`num block text-sm font-medium ${r.amount > 0 ? 'text-good' : ''}`}>{money(r.amount, { sign: true })}</span>
                  <span className="num block text-xs text-ink-3">{money(r.balance)}</span>
                </span>
              </button>
            </li>
          ))}
          {rows.length === 0 && <li className="p-8 text-center text-sm text-ink-3">No transactions here.</li>}
        </ul>

        <div className="card hidden overflow-x-auto sm:block">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-left text-xs text-ink-2">
                <th className="py-2.5 pl-4 pr-3 font-medium">Date</th>
                <th className="hidden py-2.5 pr-3 font-medium xl:table-cell">Num</th>
                <th className="py-2.5 pr-3 font-medium">Description</th>
                <th className="hidden py-2.5 pr-3 font-medium md:table-cell">{sub ? 'Account / Transfer' : 'Transfer'}</th>
                <th className="hidden w-6 py-2.5 pr-2 text-center font-medium md:table-cell" title="c = cleared, R = reconciled">
                  R
                </th>
                <th className="hidden py-2.5 pr-3 text-right font-medium sm:table-cell">{data.labels.debit}</th>
                <th className="hidden py-2.5 pr-3 text-right font-medium sm:table-cell">{data.labels.credit}</th>
                <th className="py-2.5 pr-3 text-right font-medium sm:hidden">Amount</th>
                <th className="py-2.5 pr-4 text-right font-medium">Balance</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.split} className="cursor-pointer border-b border-line last:border-0 hover:bg-hov" onClick={() => edit({ tx: r.tx })}>
                  <td className="num whitespace-nowrap py-2 pl-4 pr-3 align-top text-ink-2">{fmtDate(r.date)}</td>
                  <td className="num hidden max-w-36 truncate py-2 pr-3 align-top text-xs text-ink-3 xl:table-cell" title={r.num}>
                    {r.num}
                  </td>
                  <td className="max-w-80 py-2 pr-3 align-top">
                    <div className="truncate">{r.description}</div>
                    {(r.memo || r.notes) && (
                      <div className="truncate text-xs text-ink-3" title={r.notes || r.memo}>
                        {r.memo || r.notes.split('\n')[0]}
                      </div>
                    )}
                    <div className="truncate text-xs text-ink-3 md:hidden">{r.transfer.guid ? leaf(r.transfer.path) : r.transfer.path}</div>
                  </td>
                  <td className="hidden max-w-64 py-2 pr-3 align-top text-ink-2 md:table-cell">
                    {sub && r.account && <div className="truncate text-xs text-ink-3">{leaf(r.account)}</div>}
                    {r.transfer.guid ? (
                      <Link to={`/accounts/${r.transfer.guid}`} className="block truncate hover:underline" title={r.transfer.path} onClick={(e) => e.stopPropagation()}>
                        {r.transfer.path.split(':').slice(-2).join(' › ')}
                      </Link>
                    ) : (
                      <span className="italic">{r.transfer.path}</span>
                    )}
                  </td>
                  <td className="hidden py-2 pr-2 text-center align-top text-xs text-ink-3 md:table-cell">{REC[r.reconcile] ?? r.reconcile}</td>
                  <td className="num hidden py-2 pr-3 text-right align-top sm:table-cell">{r.debit !== null ? money(r.debit) : ''}</td>
                  <td className="num hidden py-2 pr-3 text-right align-top sm:table-cell">{r.credit !== null ? money(r.credit) : ''}</td>
                  <td className={`num py-2 pr-3 text-right align-top sm:hidden ${r.amount > 0 ? 'text-good' : ''}`}>{money(r.amount, { sign: true })}</td>
                  <td className={`num py-2 pr-4 text-right align-top ${r.balance < 0 ? 'text-bad' : 'text-ink-2'}`}>{money(r.balance)}</td>
                </tr>
              ))}
            </tbody>
            {filtered && rows.length > 0 && (
              <tfoot>
                <tr className="border-t border-line text-xs text-ink-2">
                  <td className="py-2.5 pl-4" colSpan={2}>
                    Total shown
                  </td>
                  <td className="hidden md:table-cell" colSpan={2} />
                  <td className="hidden xl:table-cell" />
                  <td className="num hidden py-2.5 pr-3 text-right sm:table-cell">{money(totalIn)}</td>
                  <td className="num hidden py-2.5 pr-3 text-right sm:table-cell">{money(totalOut)}</td>
                  <td className="num py-2.5 pr-3 text-right sm:hidden">{money(net, { sign: true })}</td>
                  <td className="num py-2.5 pr-4 text-right">Net {money(net, { sign: true })}</td>
                </tr>
              </tfoot>
            )}
          </table>
          {rows.length === 0 && <p className="p-8 text-center text-sm text-ink-3">{a.placeholder ? 'This is a heading account. Tick "Include sub-accounts" to see everything under it.' : 'No transactions here.'}</p>}
        </div>
      </div>
      {editing && <AccountModal edit={{ guid: a.guid, name: a.name, description: a.description, hidden: a.hidden, placeholder: a.placeholder }} onClose={() => setEditing(false)} />}
    </>
  )
}
