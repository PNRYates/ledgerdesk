import { useEffect, useMemo, useRef, useState } from 'react'
import type { AccountRef } from '../api'
import { leaf, parentPath, useApi } from '../lib'

function score(path: string, q: string) {
  const p = path.toLowerCase()
  const terms = q.toLowerCase().split(/[\s:]+/).filter(Boolean)
  if (!terms.length) return 1
  let s = 0
  for (const t of terms) {
    const i = p.indexOf(t)
    if (i < 0) return 0
    s += 10 - Math.min(9, i / 10)
    if (leaf(p).startsWith(t)) s += 15
  }
  return s
}

export function AccountPicker({
  value,
  onChange,
  allowPlaceholders = false,
  placeholder = 'Account…',
  autoFocus,
  exclude,
  className = '',
}: {
  value: string | null
  onChange: (guid: string) => void
  allowPlaceholders?: boolean
  placeholder?: string
  autoFocus?: boolean
  exclude?: string
  className?: string
}) {
  const { data: accounts = [] } = useApi<AccountRef[]>('/api/account-list')
  const current = accounts.find((a) => a.guid === value)
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const [hi, setHi] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLUListElement>(null)

  const matches = useMemo(() => {
    return accounts
      .filter((a) => (allowPlaceholders || !a.placeholder) && !a.units && a.guid !== exclude)
      .filter((a) => !a.hidden || a.guid === value || q.length > 1)
      .map((a) => ({ a, s: score(a.path, q) + Math.min(a.uses, 200) / 100 }))
      .filter((x) => x.s > 0)
      .sort((x, y) => (q ? y.s - x.s : x.a.path.localeCompare(y.a.path)))
      .slice(0, 60)
      .map((x) => x.a)
  }, [accounts, q, allowPlaceholders, exclude, value])

  useEffect(() => setHi(0), [q])
  useEffect(() => {
    const el = list.current?.children[hi] as HTMLElement | undefined
    el?.scrollIntoView({ block: 'nearest' })
  }, [hi])
  useEffect(() => {
    const close = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [])

  const pick = (a: AccountRef) => {
    onChange(a.guid)
    setQ('')
    setOpen(false)
  }

  return (
    <div ref={box} className={`relative ${className}`}>
      <input
        className="input"
        autoFocus={autoFocus}
        value={open ? q : current?.path ?? ''}
        placeholder={current ? current.path : placeholder}
        title={current?.path}
        onFocus={(e) => {
          setOpen(true)
          setQ('')
          e.currentTarget.select()
        }}
        onChange={(e) => {
          setQ(e.target.value)
          setOpen(true)
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setOpen(true)
            setHi((h) => Math.min(h + 1, matches.length - 1))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setHi((h) => Math.max(h - 1, 0))
          } else if ((e.key === 'Enter' || e.key === 'Tab') && open && matches[hi] && q) {
            if (e.key === 'Enter') e.preventDefault()
            pick(matches[hi])
          } else if (e.key === 'Escape') {
            setOpen(false)
          }
        }}
        role="combobox"
        aria-expanded={open}
      />
      {open && (
        <ul
          ref={list}
          className="absolute z-30 mt-1 max-h-72 w-full min-w-64 overflow-auto rounded-lg bg-surface p-1 shadow-xl ring-1 ring-ringc"
          role="listbox"
        >
          {matches.length === 0 && <li className="px-2 py-2 text-sm text-ink-3">No matching account</li>}
          {matches.map((a, i) => (
            <li
              key={a.guid}
              role="option"
              aria-selected={i === hi}
              className={`cursor-pointer rounded-md px-2 py-1.5 ${i === hi ? 'bg-hov' : ''}`}
              onPointerEnter={() => setHi(i)}
              onPointerDown={(e) => {
                e.preventDefault()
                pick(a)
              }}
            >
              <div className="text-sm">
                {a.name}
                {a.placeholder && <span className="ml-1.5 text-xs text-ink-3">heading</span>}
                {a.hidden && <span className="ml-1.5 text-xs text-ink-3">hidden</span>}
              </div>
              <div className="truncate text-xs text-ink-3">{parentPath(a.path) || 'Top level'}</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
