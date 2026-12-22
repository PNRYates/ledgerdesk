import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import type { Txn } from '../api'
import { AccountPicker } from '../components/AccountPicker'
import { PageHeader, useEditor } from '../components/Layout'
import { txKind, TxRow } from '../components/TxList'
import { fmtDate, money, useApi } from '../lib'

export default function Transactions() {
  const [sp, setSp] = useSearchParams()
  const [q, setQ] = useState(sp.get('q') ?? '')
  const start = sp.get('start') ?? ''
  const end = sp.get('end') ?? ''
  const account = sp.get('account')
  const edit = useEditor()

  // Debounce the text search into the URL.
  useEffect(() => {
    const t = setTimeout(() => {
      if ((sp.get('q') ?? '') !== q) set('q', q)
    }, 250)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q])

  const set = (k: string, v: string | null) => {
    const n = new URLSearchParams(sp)
    if (v) n.set(k, v)
    else n.delete(k)
    setSp(n, { replace: true })
  }

  const params = new URLSearchParams()
  if (sp.get('q')) params.set('q', sp.get('q')!)
  if (start) params.set('start', start)
  if (end) params.set('end', end)
  if (account) params.set('account', account)
  params.set('limit', '400')
  const { data } = useApi<Txn[]>(`/api/search?${params}`)

  const groups = useMemo(() => {
    const g: { date: string; txs: Txn[] }[] = []
    for (const t of data ?? []) {
      if (!g.length || g[g.length - 1].date !== t.date) g.push({ date: t.date, txs: [] })
      g[g.length - 1].txs.push(t)
    }
    return g
  }, [data])

  const totals = useMemo(() => {
    let inn = 0
    let out = 0
    for (const t of data ?? []) {
      const k = txKind(t)
      if (k.kind === 'in') inn += k.amount
      if (k.kind === 'out') out += -k.amount
    }
    return { inn, out }
  }, [data])

  const any = sp.get('q') || start || end || account

  return (
    <>
      <PageHeader title="Transactions" sub="Search everything: words, amounts, notes, account names." />
      <div className="space-y-4 px-4 md:px-8">
        <div className="flex flex-wrap items-end gap-2">
          <input className="input max-w-sm" placeholder="Search…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
          <label className="text-xs text-ink-2">
            From
            <input type="date" className="input mt-0.5 w-auto" value={start} onChange={(e) => set('start', e.target.value)} />
          </label>
          <label className="text-xs text-ink-2">
            To
            <input type="date" className="input mt-0.5 w-auto" value={end} onChange={(e) => set('end', e.target.value)} />
          </label>
          <div className="w-64">
            <AccountPicker value={account} onChange={(g) => set('account', g)} allowPlaceholders placeholder="Any account" />
          </div>
          {any && (
            <button
              className="btn"
              onClick={() => {
                setQ('')
                setSp(new URLSearchParams(), { replace: true })
              }}
            >
              Clear
            </button>
          )}
        </div>

        {data && (
          <p className="text-xs text-ink-2">
            {data.length === 400 ? 'Showing the latest 400' : `${data.length} transactions`}
            {any && data.length > 0 && (
              <>
                {' '}
                · <span className="text-good">{money(totals.inn)} in</span> · {money(totals.out)} spent
              </>
            )}
          </p>
        )}

        <div className="card divide-y divide-line">
          {groups.map((g) => (
            <div key={g.date} className="px-2 py-2">
              <div className="px-2 pb-1 pt-1 text-xs font-medium text-ink-2">{fmtDate(g.date)}</div>
              <ul>
                {g.txs.map((t) => (
                  <TxRow key={t.guid} tx={t} showDate={false} onClick={() => edit({ tx: t.guid })} />
                ))}
              </ul>
            </div>
          ))}
          {data && !data.length && <p className="p-8 text-center text-sm text-ink-3">Nothing matches.</p>}
          {!data && <p className="p-8 text-sm text-ink-3">Loading…</p>}
        </div>
      </div>
    </>
  )
}
