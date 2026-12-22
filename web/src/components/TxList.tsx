import type { Txn } from '../api'
import { fmtDate, leaf, money } from '../lib'

/** Classify a transaction for display: spending, income or a transfer between your own accounts. */
export function txKind(tx: Txn) {
  const spent = tx.splits.filter((s) => s.type === 'EXPENSE').reduce((a, s) => a + s.amount, 0)
  const earned = -tx.splits.filter((s) => s.type === 'INCOME').reduce((a, s) => a + s.amount, 0)
  if (spent > 0 && spent >= earned) return { kind: 'out' as const, amount: -(spent - Math.max(0, earned)) }
  if (earned > 0) return { kind: 'in' as const, amount: earned - Math.max(0, spent) }
  if (spent < 0) return { kind: 'in' as const, amount: -spent }
  return { kind: 'move' as const, amount: tx.amount }
}

export function flowLabel(tx: Txn) {
  const from = tx.splits.filter((s) => s.amount < 0)
  const to = tx.splits.filter((s) => s.amount > 0)
  const name = (xs: typeof from) => (xs.length === 1 ? leaf(xs[0].path) : xs.length ? `${xs.length} accounts` : '—')
  return `${name(from)} → ${name(to)}`
}

export function TxRow({ tx, onClick, showDate = true }: { tx: Txn; onClick: () => void; showDate?: boolean }) {
  const k = txKind(tx)
  return (
    <li>
      <button className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-lg px-2 py-2 text-left hover:bg-hov" onClick={onClick}>
        <span className="min-w-0">
          <span className="block truncate text-sm">{tx.description}</span>
          <span className="block truncate text-xs text-ink-3">
            {showDate && `${fmtDate(tx.date, { year: false })} · `}
            {flowLabel(tx)}
          </span>
        </span>
        <span className={`num text-sm font-medium ${k.kind === 'in' ? 'text-good' : k.kind === 'move' ? 'text-ink-2' : ''}`}>
          {k.kind === 'move' ? money(k.amount) : money(k.amount, { sign: true })}
        </span>
      </button>
    </li>
  )
}
