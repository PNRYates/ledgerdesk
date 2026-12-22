import { useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError, invalidateAll, type AccountRef, type PayerOrigin, type Quickfill, type Status, type Txn } from '../api'
import { money, todayISO, useApi } from '../lib'
import { AccountPicker } from './AccountPicker'

type Line = {
  key: number; guid?: string; account: string | null; memo: string; debit: string; credit: string
  reconcile?: string; payer?: PayerOrigin; importedMemo?: string
}
type SourceLine = Quickfill['splits'][number] & { guid?: string; reconcile?: string }

let k = 0
const blank = (): Line => ({ key: ++k, account: null, memo: '', debit: '', credit: '' })

function cents(s: string) {
  const v = parseFloat(s.replace(/[$,\s]/g, ''))
  return Number.isFinite(v) ? Math.round(v * 100) : 0
}
const fmt = (c: number) => (c / 100).toFixed(2)

function toLines(splits: SourceLine[], keepGuid: boolean): Line[] {
  return splits.map((s) => ({
    key: ++k,
    guid: keepGuid ? s.guid : undefined,
    account: s.account,
    memo: s.memo,
    payer: s.payer ?? undefined,
    debit: s.amount > 0 ? s.amount.toFixed(2) : '',
    credit: s.amount < 0 ? (-s.amount).toFixed(2) : '',
    reconcile: keepGuid ? s.reconcile : undefined,
  }))
}

const CREDIT_NATURE = new Set(['INCOME', 'LIABILITY', 'CREDIT', 'EQUITY', 'PAYABLE'])

/** Reimbursable expenses are posted to a receivable. */
export const OWED_PATH = 'Assets:Receivables:Reimbursements'
const OWED_NOTE = 'reimbursable by client'
// Only remove an exact terminal convention on imports. An ordinary sentence
// containing those words (or text after them) isn't an automatic note.
const OWED_RE = /(?:^|; )reimbursable by client$/i

function markMemo(memo: string, desc: string) {
  if (OWED_RE.test(memo)) return memo
  const base = memo || desc.trim()
  return base ? `${base}; ${OWED_NOTE}` : 'Reimbursable by client'
}

type Editable = Txn & { revision: string }

async function readForEdit(guid: string) {
  const tx = await api<Editable>(`/api/transactions/${guid}`, { cache: 'no-store' })
  if (tx.guid !== guid || !/^[0-9a-f]{64}$/.test(tx.revision)) {
    throw new Error('Could not check this transaction’s version. Reload the app before editing.')
  }
  return tx
}

export type EditorTarget = { tx: string | null; account?: string; copyFrom?: Txn }

export function TxEditor({ target, onClose }: { target: EditorTarget; onClose: (changed: boolean) => void }) {
  const { data: accounts = [] } = useApi<AccountRef[]>('/api/account-list')
  const { data: status } = useApi<Status>('/api/status')
  const { data: quick = [] } = useApi<Quickfill[]>('/api/quickfill')
  // undefined = existing transaction still loading; only null means create (including Duplicate).
  const [loaded, setLoaded] = useState<Editable | null | undefined>(target.tx ? undefined : null)
  const [date, setDate] = useState(todayISO())
  const [num, setNum] = useState('')
  const [desc, setDesc] = useState('')
  const [notes, setNotes] = useState('')
  const [lines, setLines] = useState<Line[]>([blank(), blank()])
  const [srcVer, setSrcVer] = useState(0)
  const loadLines = (ls: Line[]) => {
    setLines(ls)
    setSrcVer((v) => v + 1)
  }
  const [split, setSplit] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState<Error | null>(null)
  const removed = conflict instanceof ApiError && conflict.status === 404
  const [drafts, setDrafts] = useState<string[]>([])
  const form = useRef<HTMLDivElement>(null)
  const writing = useRef(false) // also covers shortcut events before React renders busy
  const draftKey = useRef<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [suggest, setSuggest] = useState(false)
  const [touched, setTouched] = useState(false)
  const [owedHint, setOwedHint] = useState<string | null>(null)
  const descRef = useRef<HTMLInputElement>(null)
  const acctType = (g: string | null) => accounts.find((a) => a.guid === g)?.type ?? ''

  const showTransaction = (t: Editable) => {
    draftKey.current = null
    setLoaded(t)
    setDate(t.date)
    setNum(t.num)
    setDesc(t.description)
    setNotes(t.notes)
    loadLines(toLines(t.splits, true))
    // Memos force the split view, except the automatic "reimbursable by client" note.
    setSplit(t.splits.length > 2 || t.splits.some((s) => s.memo && !OWED_RE.test(s.memo)))
    setOwedHint(null)
  }

  // Load an existing transaction, or set up a new one.
  useEffect(() => {
    if (target.tx) {
      let active = true
      readForEdit(target.tx).then((t) => { if (active) showTransaction(t) },
        (e) => { if (active) setError(e.message) })
      return () => { active = false }
    } else if (target.copyFrom) {
      const t = target.copyFrom
      setDesc(t.description)
      setNotes('')
      loadLines(toLines(t.splits, false))
      setSplit(t.splits.length > 2)
    } else if (target.account) {
      const l = blank()
      l.account = target.account
      loadLines([l, blank()])
    }
  }, [target])

  const readOnly = !!loaded?.splits.some((s) => s.units)
  const locked = !!status?.locked

  // ---------- simple (from -> to) view
  const used = lines.filter((l) => l.account || cents(l.debit) || cents(l.credit))
  const simpleOk = used.length <= 2
  const [simple, setSimpleState] = useState<{ from: string | null; to: string | null; amount: string }>({ from: null, to: null, amount: '' })

  // Derive the simple view from the lines (on load, and when leaving split view).
  const syncSimpleFromLines = (ls: Line[]) => {
    const to = ls.find((l) => cents(l.debit) > 0)
    const from = ls.find((l) => cents(l.credit) > 0)
    if (to && from) {
      setSimpleState({ from: from.account, to: to.account, amount: fmt(cents(to.debit)) })
      return
    }
    const known = ls.filter((l) => l.account).map((l) => l.account as string)
    const a = known[0] ?? null
    const b = known[1] ?? null
    // A spending account goes on the "To" side by default; everything else on "From".
    const aIsTo = acctType(a) === 'EXPENSE' && !CREDIT_NATURE.has(acctType(a))
    setSimpleState(aIsTo ? { from: b, to: a, amount: '' } : { from: a, to: b, amount: '' })
  }
  useEffect(() => {
    if (accounts.length) syncSimpleFromLines(lines)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [srcVer, accounts.length])

  const setSimple = (from: string | null, to: string | null, amt: string) => {
    setSimpleState({ from, to, amount: amt })
    const c = cents(amt)
    setLines((prev) => {
      const fromPrev = prev.find((l) => l.account === from && from) ?? prev.find((l) => cents(l.credit) > 0)
      const toPrev = prev.find((l) => l.account === to && to && l !== fromPrev) ?? prev.find((l) => cents(l.debit) > 0 && l !== fromPrev)
      return [
        { ...(fromPrev ?? blank()), account: from, debit: '', credit: c ? fmt(c) : '' },
        { ...(toPrev ?? blank()), account: to, debit: c ? fmt(c) : '', credit: '' },
      ]
    })
    setTouched(true)
  }
  const fromAcc = simple.from
  const toAcc = simple.to
  const simpleAmount = simple.amount

  const showSimple = !split && simpleOk

  // ---------- "Mine" vs "Reimbursable"
  const owedAcc = accounts.find((a) => a.path === OWED_PATH)?.guid ?? null
  const isSpendLine = (l: Line) => cents(l.debit) > 0 && (!l.account || acctType(l.account) === 'EXPENSE' || (!!owedAcc && l.account === owedAcc))
  const targets = owedAcc && !readOnly ? lines.filter(isSpendLine) : []
  const isOwed = targets.length > 0 && targets.every((l) => l.account === owedAcc)
  const mixed = !isOwed && targets.some((l) => l.account === owedAcc)
  const showHint = !!owedHint && targets.some((l) => !l.account)

  const setOwed = (want: boolean) => {
    if (!owedAcc || want === isOwed || !targets.length) return
    // Undo only the most recent group we moved. A separately allocated
    // receivable on the same purchase stays exactly as the user entered it.
    const step = Math.max(0, ...targets.filter((l) => l.account === owedAcc).map((l) => l.payer?.step ?? 0))
    const next = lines.map((l): Line => {
      if (!targets.includes(l)) return l
      if (want) {
        if (l.account === owedAcc) return l
        if (!l.account && l.importedMemo !== undefined && l.memo === l.importedMemo.replace(OWED_RE, '')) {
          return { ...l, account: owedAcc, memo: l.importedMemo, importedMemo: undefined }
        }
        const marked = markMemo(l.memo, desc)
        return { ...l, account: owedAcc, memo: marked, importedMemo: undefined,
          payer: { account: l.account, memo: l.memo, marked, step: step + 1 } }
      }
      const origin = l.payer
      if (step && origin?.step !== step) return l
      const source = accounts.find((a) => a.guid === origin?.account)
      const account = source?.type === 'EXPENSE' && !source.placeholder && !source.units ? source.guid : null
      // Restore even empty, description-equal or marker-like memos verbatim.
      // If the user edited the tagged memo, keep the edit instead.
      const memo = origin && l.memo === origin.marked ? origin.memo : l.memo.replace(OWED_RE, '')
      return { ...l, account, memo, payer: undefined, importedMemo: origin ? undefined : l.memo }
    })
    setLines(next)
    if (showSimple) syncSimpleFromLines(next)
    setOwedHint(!want && next.some((l) => isSpendLine(l) && !l.account) ? 'Pick what each line was spent on.' : null)
    setTouched(true)
  }

  // ---------- balance
  const total = lines.reduce((s, l) => s + cents(l.debit) - cents(l.credit), 0)

  const update = (key: number, patch: Partial<Line>) => {
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)))
    setTouched(true)
  }

  const balanceIt = () => {
    const empty = lines.find((l) => !cents(l.debit) && !cents(l.credit))
    const target = empty ?? lines[lines.length - 1]
    const cur = cents(target.debit) - cents(target.credit) - total
    update(target.key, { debit: cur > 0 ? fmt(cur) : '', credit: cur < 0 ? fmt(-cur) : '' })
  }

  const sugg = useMemo(() => {
    const q = desc.trim().toLowerCase()
    if (!q || loaded) return []
    return quick.filter((x) => x.description.toLowerCase().includes(q) && x.description.toLowerCase() !== q).slice(0, 8)
  }, [desc, quick, loaded])

  const applyQuick = (qf: Quickfill) => {
    setDesc(qf.description)
    setSuggest(false)
    loadLines(toLines(qf.splits, false))
    setSplit(qf.splits.length > 2)
    setTouched(true)
  }

  const writeFailed = (e: unknown) => {
    if (loaded && e instanceof ApiError && e.status === 412) {
      setConflict(e)
      setConfirmDelete(false)
      setTouched(true)
      invalidateAll()
    } else {
      setError((e as Error).message)
    }
  }

  // Only an explicit review replaces the form. Preserve a readable copy of
  // every draft; never attach a fresh version to unsaved, stale lines.
  const review = async () => {
    if (!loaded || writing.current) return
    writing.current = true
    setBusy(true)
    try {
      const latest = await readForEdit(loaded.guid)
      const path = (g: string | null) => accounts.find((a) => a.guid === g)?.path ?? g ?? 'No account'
      const draft = [date, num && `Num: ${num}`, desc, notes && `Notes: ${notes}`, ...lines.map((l) => {
        const origin = l.payer && l.account === owedAcc && `Originally ${path(l.payer.account)}: ${l.payer.memo}`
        return [path(l.account), l.debit && `Debit ${l.debit}`, l.credit && `Credit ${l.credit}`, l.memo, origin]
          .filter(Boolean).join(' · ')
      })].filter(Boolean).join('\n')
      setDrafts((previous) => [...previous, draft])
      showTransaction(latest)
      setConflict(null)
      form.current?.scrollTo(0, 0)
    } catch (e) {
      setConflict(e as Error)
    } finally {
      writing.current = false
      setBusy(false)
    }
  }

  const saveBlocked = !!conflict || loaded === undefined || readOnly || locked || confirmDelete || showHint
  const save = async () => {
    if (writing.current || saveBlocked) return
    setError(null)
    if (total !== 0) {
      setError(`Out of balance by ${money(Math.abs(total) / 100)}.`)
      return
    }
    writing.current = true
    setBusy(true)
    const body = {
      date,
      num,
      description: desc,
      notes,
      splits: lines
        .filter((l) => l.account || cents(l.debit) || cents(l.credit))
        .map((l) => ({
          guid: l.guid, account: l.account, memo: l.memo,
          payer: l.account === owedAcc && cents(l.debit) > 0 ? l.payer : undefined,
          amount: fmt(cents(l.debit) - cents(l.credit)),
        })),
    }
    try {
      // Stable across a lost reply, distinct for another editor, Duplicate or review.
      draftKey.current ??= Array.from(crypto.getRandomValues(new Uint8Array(16)),
        (byte) => byte.toString(16).padStart(2, '0')).join('')
      if (loaded) {
        await api(`/api/transactions/${loaded.guid}`, {
          method: 'PUT', headers: { 'If-Match': `"${loaded.revision}"` },
          json: { ...body, editKey: draftKey.current },
        })
      } else {
        await api('/api/transactions', { method: 'POST', json: { ...body, createKey: draftKey.current } })
      }
      invalidateAll()
      onClose(true)
    } catch (e) {
      writeFailed(e)
    } finally {
      writing.current = false
      setBusy(false)
    }
  }

  const del = async () => {
    if (!loaded || writing.current || conflict || !confirmDelete || locked || readOnly) return
    writing.current = true
    setBusy(true)
    setError(null)
    try {
      await api(`/api/transactions/${loaded.guid}`, {
        method: 'DELETE', headers: { 'If-Match': `"${loaded.revision}"` },
      })
      invalidateAll()
      onClose(true)
    } catch (e) {
      writeFailed(e)
      writing.current = false
      setBusy(false)
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose(false)
      // AccountPicker consumes Enter to select an account, before that change renders.
      if (!e.defaultPrevented && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        if (!e.repeat) void save()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const title = loaded !== null ? 'Edit transaction' : target.copyFrom ? 'Duplicate transaction' : 'New transaction'

  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/30 sm:items-center sm:p-6" onPointerDown={(e) => e.target === e.currentTarget && !touched && onClose(false)}>
      <div className="card flex max-h-[94vh] w-full max-w-3xl flex-col overflow-hidden rounded-b-none sm:rounded-b-[14px]" role="dialog" aria-label={title}>
        <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
          <h2 className="text-base font-semibold">{title}</h2>
          <button className="rounded-md px-2 py-1 text-ink-2 hover:bg-hov" onClick={() => onClose(false)} aria-label="Close">
            ✕
          </button>
        </div>

        {loaded === undefined && <div role="status" className="px-5 py-4 text-sm">{error ?? 'Loading…'}</div>}
        <div ref={form} className="space-y-4 overflow-y-auto px-5 py-4" hidden={loaded === undefined} inert={busy}>
          {drafts.map((draft, i) => (
            <details key={i} open={i === drafts.length - 1} className="rounded-lg bg-warn-bg px-3 py-2 text-sm text-warn-ink">
              <summary className="cursor-pointer">Your previous draft · copy any changes into the latest version below</summary>
              <div className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">{draft}</div>
            </details>
          ))}
          {locked && (
            <div className="rounded-lg bg-warn-bg px-3 py-2 text-sm text-warn-ink">
              ⚠ The book is open in {status?.lockedBy}. Close GnuCash to make changes here.
            </div>
          )}
          {readOnly && (
            <div className="rounded-lg bg-warn-bg px-3 py-2 text-sm text-warn-ink">
              ⚠ This one moves fund units, so it's view-only here.
            </div>
          )}

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-[9.5rem_minmax(0,1fr)_9rem]">
            <label className="block">
              <span className="mb-1 block text-xs text-ink-2">Date</span>
              <input type="date" className="input" value={date} onChange={(e) => (setDate(e.target.value), setTouched(true))} disabled={readOnly} />
            </label>
            <label className="relative col-span-2 block sm:col-span-1 sm:row-start-1 sm:col-start-2">
              <span className="mb-1 block text-xs text-ink-2">Description</span>
              <input
                ref={descRef}
                className="input"
                value={desc}
                autoFocus={!target.tx}
                placeholder="e.g. Woolworths"
                disabled={readOnly}
                onChange={(e) => (setDesc(e.target.value), setSuggest(true), setTouched(true))}
                onBlur={() => setTimeout(() => setSuggest(false), 150)}
              />
              {suggest && sugg.length > 0 && (
                <ul className="absolute z-30 mt-1 w-full rounded-lg bg-surface p-1 shadow-xl ring-1 ring-ringc">
                  {sugg.map((s) => (
                    <li key={s.description}>
                      <button className="flex w-full justify-between rounded-md px-2 py-1.5 text-left text-sm hover:bg-hov" onPointerDown={(e) => (e.preventDefault(), applyQuick(s))}>
                        <span>{s.description}</span>
                        <span className="num text-xs text-ink-3">{money(s.splits.reduce((a, x) => a + Math.max(0, x.amount), 0))}</span>
                      </button>
                    </li>
                  ))}
                  <li className="px-2 pt-1 text-[11px] text-ink-3">Picking one copies its accounts and amount, like GnuCash.</li>
                </ul>
              )}
            </label>
            <label className="block sm:col-start-3 sm:row-start-1">
              <span className="mb-1 block text-xs text-ink-2">Num</span>
              <input className="input num" value={num} placeholder="auto" onChange={(e) => (setNum(e.target.value), setTouched(true))} disabled={readOnly} />
            </label>
          </div>

          {showSimple ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_9rem]">
              <label className="block">
                <span className="mb-1 block text-xs text-ink-2">From (money comes out of)</span>
                <AccountPicker value={fromAcc} onChange={(g) => setSimple(g, toAcc, simpleAmount)} />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs text-ink-2">To (money goes into / spent on)</span>
                <AccountPicker value={toAcc} onChange={(g) => setSimple(fromAcc, g, simpleAmount)} />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs text-ink-2">Amount</span>
                <input
                  className="input num text-right"
                  inputMode="decimal"
                  value={simpleAmount}
                  placeholder="0.00"
                  onChange={(e) => setSimple(fromAcc, toAcc, e.target.value)}
                />
              </label>
            </div>
          ) : (
            <div>
              <div className="hidden grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_7rem_7rem_1.5rem] gap-2 px-1 pb-1 text-xs text-ink-2 sm:grid">
                <span>Account</span>
                <span>Memo</span>
                <span className="text-right" title="Money into an account, or spent on an expense">Debit (in)</span>
                <span className="text-right" title="Money out of an account, or earned as income">Credit (out)</span>
                <span />
              </div>
              <div className="space-y-2">
                {lines.map((l) => (
                  <div key={l.key} className="grid grid-cols-2 gap-2 rounded-lg p-1 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_7rem_7rem_1.5rem] sm:p-0">
                    <div className="col-span-2 sm:col-span-1">
                      {readOnly ? (
                        <div className="input truncate">{accounts.find((a) => a.guid === l.account)?.path}</div>
                      ) : (
                        <AccountPicker value={l.account} onChange={(g) => update(l.key, { account: g })} />
                      )}
                    </div>
                    <input className="input col-span-2 sm:col-span-1" placeholder="Memo" value={l.memo} onChange={(e) => update(l.key, { memo: e.target.value })} disabled={readOnly} />
                    <input className="input num text-right" inputMode="decimal" placeholder="Debit" value={l.debit} onChange={(e) => update(l.key, { debit: e.target.value, credit: e.target.value ? '' : l.credit })} disabled={readOnly} />
                    <input className="input num text-right" inputMode="decimal" placeholder="Credit" value={l.credit} onChange={(e) => update(l.key, { credit: e.target.value, debit: e.target.value ? '' : l.debit })} disabled={readOnly} />
                    <button
                      className="hidden items-center justify-center rounded-md text-ink-3 hover:bg-hov hover:text-ink sm:flex"
                      title="Remove line"
                      disabled={readOnly || lines.length <= 2}
                      onClick={() => (setLines((ls) => ls.filter((x) => x.key !== l.key)), setTouched(true))}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
              {!readOnly && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button className="btn" onClick={() => setLines((ls) => [...ls, blank()])}>
                    + Add line
                  </button>
                  {total !== 0 && (
                    <>
                      <span className="text-sm text-bad">Out of balance by {money(Math.abs(total) / 100)}</span>
                      <button className="btn" onClick={balanceIt}>
                        Balance it
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {!readOnly && (
            <button className="text-xs text-accent hover:underline" onClick={() => {
                if (split) syncSimpleFromLines(lines)
                setSplit((s) => !s)
              }} disabled={!split && !simpleOk}>
              {showSimple ? 'Split into more lines / add memos' : simpleOk ? 'Back to simple view' : ''}
            </button>
          )}

          {owedAcc && !readOnly && targets.length > 0 && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg bg-surface-2 px-3 py-2">
              <span className="text-xs text-ink-2">Who's paying?</span>
              <div className="seg bg-surface">
                <button aria-pressed={!isOwed} onClick={() => setOwed(false)}>
                  Me
                </button>
                <button aria-pressed={isOwed} onClick={() => setOwed(true)}>
                  Reimbursable
                </button>
              </div>
              <span className={`text-xs ${showHint ? 'text-bad' : 'text-ink-3'}`}>
                {showHint ? owedHint : mixed ? 'Separate reimbursement lines stay as entered.' : (isOwed ? "Tracked as a receivable until reimbursed." : 'Counts as your own spending.')}
              </span>
            </div>
          )}

          <label className="block">
            <span className="mb-1 block text-xs text-ink-2">Notes</span>
            <textarea className="input min-h-16" value={notes} onChange={(e) => (setNotes(e.target.value), setTouched(true))} disabled={readOnly} />
          </label>

          {loaded && (
            <p className="text-xs text-ink-3">
              Entered {loaded.entered ? new Date(loaded.entered + 'Z').toLocaleString('en-AU', { dateStyle: 'medium', timeStyle: 'short' }) : 'unknown'}
              {loaded.splits.some((s) => s.reconcile === 'y') && ' · reconciled'}
              {loaded.splits.some((s) => s.reconcile === 'c') && ' · cleared'}
            </p>
          )}
          {error && <div className="rounded-lg bg-warn-bg px-3 py-2 text-sm text-warn-ink">{error}</div>}
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3">
          {conflict && (
            <>
              <div role="alert" className="w-full text-sm text-warn-ink">
                {conflict.message} {removed ? 'Copy any changes you want to keep before closing.'
                  : 'Your draft is still here. Review keeps a copy in this editor.'}
              </div>
              {!removed && <button className="btn" onClick={review} disabled={busy}>Review latest</button>}
            </>
          )}
          {loaded && !readOnly && !conflict && (
            confirmDelete ? (
              <>
                <span className="text-sm">Delete this transaction?</span>
                <button className="btn btn-danger" onClick={del} disabled={busy || locked}>
                  Yes, delete
                </button>
                <button className="btn" onClick={() => setConfirmDelete(false)}>
                  Keep it
                </button>
              </>
            ) : (
              <button className="btn btn-danger" onClick={() => setConfirmDelete(true)} disabled={busy || locked}>
                Delete
              </button>
            )
          )}
          {loaded && !readOnly && !confirmDelete && !conflict && !busy && (
            <DuplicateButton tx={loaded} onDuplicate={(t) => {
              draftKey.current = null
              setLoaded(null)
              setDate(todayISO())
              setNum('')
              setNotes('')
              loadLines(toLines(t.splits, false))
            }} />
          )}
          <div className="ml-auto flex gap-2">
            <button className="btn" onClick={() => onClose(false)}>
              {readOnly || removed ? 'Close' : 'Cancel'}
            </button>
            {!readOnly && (
              <button className="btn btn-primary" onClick={save} disabled={busy || saveBlocked || total !== 0} title="Save (Ctrl/⌘ + Enter)">
                {busy && !conflict ? 'Saving…' : 'Save'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

function DuplicateButton({ tx, onDuplicate }: { tx: Txn; onDuplicate: (t: Txn) => void }) {
  return (
    <button className="btn" onClick={() => onDuplicate(tx)} title="Copy this into a new transaction dated today">
      Duplicate
    </button>
  )
}
