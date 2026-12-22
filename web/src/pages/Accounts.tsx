import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import type { AccountNode } from '../api'
import { AccountModal } from '../components/AccountModal'
import { PageHeader } from '../components/Layout'
import { money, useApi } from '../lib'

function usePersist<T>(key: string, init: T) {
  const [v, setV] = useState<T>(() => {
    try {
      const s = localStorage.getItem(key)
      return s ? (JSON.parse(s) as T) : init
    } catch {
      return init
    }
  })
  const set = (x: T) => {
    setV(x)
    localStorage.setItem(key, JSON.stringify(x))
  }
  return [v, set] as const
}

function visible(n: AccountNode, showHidden: boolean, showZero: boolean): boolean {
  if (n.hidden && !showHidden) return false
  if (!showZero && n.balance === 0 && n.thisMonth === 0 && !n.children.some((c) => visible(c, showHidden, showZero))) return false
  return true
}

export default function Accounts() {
  const { data } = useApi<AccountNode[]>('/api/accounts')
  const [showHidden, setShowHidden] = usePersist('acc.hidden', false)
  const [showZero, setShowZero] = usePersist('acc.zero', false)
  const [collapsed, setCollapsed] = usePersist<Record<string, boolean>>('acc.collapsed', {})
  const [creating, setCreating] = useState(false)
  const nav = useNavigate()

  const toggle = (g: string) => setCollapsed({ ...collapsed, [g]: !collapsed[g] })

  const rows = (n: AccountNode, depth: number): React.ReactNode[] => {
    if (!visible(n, showHidden, showZero)) return []
    const kids = n.children.filter((c) => visible(c, showHidden, showZero))
    const open = !collapsed[n.guid]
    const out: React.ReactNode[] = [
      <tr key={n.guid} className={`group cursor-pointer border-t border-line hover:bg-hov ${n.hidden ? 'text-ink-3' : ''}`} onClick={() => nav(`/accounts/${n.guid}`)}>
        <td className="py-2 pr-2" style={{ paddingLeft: `${0.75 + depth * 1.1}rem` }}>
          <span className="inline-flex items-center gap-1">
            {kids.length ? (
              <button
                className="-ml-1 flex h-5 w-5 items-center justify-center rounded text-ink-3 hover:bg-hov hover:text-ink"
                onClick={(e) => {
                  e.stopPropagation()
                  toggle(n.guid)
                }}
                aria-label={open ? 'Collapse' : 'Expand'}
              >
                <span className={`inline-block text-[10px] transition ${open ? 'rotate-90' : ''}`}>▶</span>
              </button>
            ) : (
              <span className="inline-block w-4" />
            )}
            <span className={n.placeholder ? 'font-medium' : ''}>{n.name}</span>
            {n.hidden && <span className="ml-1 text-[11px] text-ink-3">hidden</span>}
          </span>
        </td>
        <td className="hidden max-w-64 truncate py-2 pr-4 text-xs text-ink-3 lg:table-cell">{n.description}</td>
        <td className={`num hidden py-2 pr-4 text-right text-sm sm:table-cell ${n.thisMonth ? 'text-ink-2' : 'text-ink-3'}`}>{n.thisMonth ? money(n.thisMonth, { sign: true }) : '—'}</td>
        <td className={`num py-2 pr-3 text-right text-sm ${n.placeholder && depth === 0 ? 'font-semibold' : ''} ${n.balance < 0 ? 'text-bad' : ''}`}>{money(n.balance)}</td>
      </tr>,
    ]
    if (open) kids.forEach((c) => out.push(...rows(c, depth + 1)))
    return out
  }

  return (
    <>
      <PageHeader title="Accounts" sub="Like GnuCash's account tree. Click an account to open its register.">
        <label className="flex items-center gap-1.5 text-sm text-ink-2">
          <input type="checkbox" checked={showZero} onChange={(e) => setShowZero(e.target.checked)} /> Zero balances
        </label>
        <label className="flex items-center gap-1.5 text-sm text-ink-2">
          <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} /> Hidden
        </label>
        <button className="btn" onClick={() => setCreating(true)}>
          + New account
        </button>
      </PageHeader>
      <div className="px-4 md:px-8">
        <div className="card overflow-hidden">
          <table className="w-full">
            <thead>
              <tr className="text-left text-xs text-ink-2">
                <th className="py-2.5 pl-3 font-medium">Account</th>
                <th className="hidden py-2.5 font-medium lg:table-cell">Description</th>
                <th className="hidden py-2.5 pr-4 text-right font-medium sm:table-cell">This month</th>
                <th className="py-2.5 pr-3 text-right font-medium">Balance</th>
              </tr>
            </thead>
            <tbody className="text-sm">{data?.flatMap((n) => rows(n, 0))}</tbody>
          </table>
          {!data && <p className="p-6 text-sm text-ink-3">Loading…</p>}
        </div>
      </div>
      {creating && <AccountModal onClose={() => setCreating(false)} />}
    </>
  )
}
