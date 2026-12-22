import { useState } from 'react'
import { api, invalidateAll, type AccountRef } from '../api'
import { useApi } from '../lib'
import { AccountPicker } from './AccountPicker'

const TYPES: Record<string, string[]> = {
  ASSET: ['ASSET', 'BANK', 'CASH'],
  BANK: ['BANK', 'ASSET', 'CASH'],
  CASH: ['CASH', 'BANK', 'ASSET'],
  LIABILITY: ['LIABILITY', 'CREDIT'],
  CREDIT: ['CREDIT', 'LIABILITY'],
  INCOME: ['INCOME'],
  EXPENSE: ['EXPENSE'],
  EQUITY: ['EQUITY'],
}
const NAMES: Record<string, string> = {
  ASSET: 'Asset',
  BANK: 'Bank',
  CASH: 'Cash',
  LIABILITY: 'Liability',
  CREDIT: 'Credit card',
  INCOME: 'Income',
  EXPENSE: 'Expense',
  EQUITY: 'Equity',
}

/** Create a new account, or edit an existing one's name, description and flags. */
export function AccountModal({
  onClose,
  edit,
  parent: initialParent,
}: {
  onClose: (created?: string) => void
  edit?: { guid: string; name: string; description: string; hidden: boolean; placeholder: boolean }
  parent?: string
}) {
  const { data: accounts = [] } = useApi<AccountRef[]>('/api/account-list')
  const [parent, setParent] = useState<string | null>(initialParent ?? null)
  const [name, setName] = useState(edit?.name ?? '')
  const [description, setDescription] = useState(edit?.description ?? '')
  const [placeholder, setPlaceholder] = useState(edit?.placeholder ?? false)
  const [hidden, setHidden] = useState(edit?.hidden ?? false)
  const ptype = accounts.find((a) => a.guid === parent)?.type ?? ''
  const [type, setType] = useState<string>('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const types = TYPES[ptype] ?? []
  const chosenType = types.includes(type) ? type : types[0]

  const save = async () => {
    setBusy(true)
    setError(null)
    try {
      if (edit) {
        await api(`/api/accounts/${edit.guid}`, { method: 'PUT', json: { name, description, placeholder, hidden } })
        invalidateAll()
        onClose()
      } else {
        const r = await api<{ guid: string }>('/api/accounts', { method: 'POST', json: { name, parent, type: chosenType, description, placeholder } })
        invalidateAll()
        onClose(r.guid)
      }
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/30 sm:items-center sm:p-6">
      <div className="card w-full max-w-md space-y-4 p-5" role="dialog">
        <h2 className="text-base font-semibold">{edit ? 'Edit account' : 'New account'}</h2>
        {!edit && (
          <label className="block">
            <span className="mb-1 block text-xs text-ink-2">Goes under</span>
            <AccountPicker value={parent} onChange={setParent} allowPlaceholders placeholder="Parent account…" />
          </label>
        )}
        <label className="block">
          <span className="mb-1 block text-xs text-ink-2">Name</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus={!!edit} />
        </label>
        {!edit && types.length > 1 && (
          <label className="block">
            <span className="mb-1 block text-xs text-ink-2">Type</span>
            <select className="input" value={chosenType} onChange={(e) => setType(e.target.value)}>
              {types.map((t) => (
                <option key={t} value={t}>
                  {NAMES[t]}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="block">
          <span className="mb-1 block text-xs text-ink-2">Description (optional)</span>
          <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={placeholder} onChange={(e) => setPlaceholder(e.target.checked)} /> Heading only (placeholder, can't hold transactions)
        </label>
        {edit && (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} /> Hidden
          </label>
        )}
        {error && <div className="rounded-lg bg-warn-bg px-3 py-2 text-sm text-warn-ink">{error}</div>}
        <div className="flex justify-end gap-2">
          <button className="btn" onClick={() => onClose()}>
            Cancel
          </button>
          <button className="btn btn-primary" onClick={save} disabled={busy || !name.trim() || (!edit && !parent)}>
            {busy ? 'Saving…' : edit ? 'Save' : 'Create'}
          </button>
        </div>
      </div>
    </div>
  )
}
