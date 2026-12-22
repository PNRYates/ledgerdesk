export type PayerOrigin = { account: string | null; memo: string; marked: string; step: number }

export type Split = {
  payer?: PayerOrigin | null
  guid: string
  account: string
  path: string
  type: string
  memo: string
  reconcile: string
  amount: number
  quantity: number
  units: boolean
}

export type Txn = {
  guid: string
  num: string
  date: string
  description: string
  notes: string
  entered: string | null
  amount: number
  splits: Split[]
}

export type AccountNode = {
  guid: string
  name: string
  path: string
  type: string
  placeholder: boolean
  hidden: boolean
  description: string
  code: string
  balance: number
  own: number
  thisMonth: number
  count: number
  units: boolean
  quantity: number | null
  children: AccountNode[]
}

export type AccountRef = {
  guid: string
  path: string
  name: string
  type: string
  placeholder: boolean
  hidden: boolean
  units: boolean
  uses: number
}

export type RegisterRow = {
  tx: string
  split: string
  date: string
  num: string
  description: string
  memo: string
  notes: string
  reconcile: string
  amount: number
  debit: number | null
  credit: number | null
  balance: number
  transfer: { guid: string | null; path: string }
  account: string | null
  lines: number
}

export type Register = {
  account: {
    guid: string
    path: string
    name: string
    type: string
    placeholder: boolean
    description: string
    hidden: boolean
    units: boolean
    children: number
    parents: { guid: string; name: string }[]
    balance: number
  }
  labels: { debit: string; credit: string }
  rows: RegisterRow[]
}

export type CatNode = {
  guid: string
  name: string
  path: string
  total: number
  own: number
  children: CatNode[]
}

export type Monthly = { month: string; income: number; spending: number }

export type Overview = {
  today: string
  period: { start: string; end: string }
  tiles: {
    netWorth: number
    netWorthChange30d: number
    cash: number
    offset: number
    offsetInterest: number
    owedToYou: number
    loan: number
    equipment: number
  }
  accountsQuick: { guid: string; path: string; name: string; balance: number }[]
  receivableAccount: string | null
  netWorthSeries: { date: string; netWorth: number; assets: number; liabilities: number }[]
  monthly: Monthly[]
  spending: CatNode
  income: CatNode
  recent: Txn[]
}

export type Status = {
  locked: boolean
  lockedBy: string | null
  bookModified: number
  transactions: number
  lastEntered: string | null
  latestDate: string
}

export type Quickfill = {
  description: string
  date: string
  splits: { account: string; memo: string; amount: number; payer?: PayerOrigin | null }[]
}

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function api<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const opts: RequestInit = { ...init, credentials: 'same-origin' }
  if (init?.json !== undefined) {
    opts.body = JSON.stringify(init.json)
    opts.headers = { 'Content-Type': 'application/json', ...(init.headers || {}) }
  }
  const res = await fetch(path, opts)
  if (!res.ok) {
    let msg = `Something went wrong (${res.status}).`
    try {
      const body = await res.json()
      if (body.detail) msg = typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail)
    } catch {
      /* not json */
    }
    throw new ApiError(res.status, msg)
  }
  return res.json() as Promise<T>
}

// Tiny shared cache so pages re-render instantly and refresh after edits.
type Entry = { data?: unknown; promise?: Promise<unknown>; at: number }
const cache = new Map<string, Entry>()
const listeners = new Set<() => void>()

export function cached<T>(path: string): Promise<T> {
  const e = cache.get(path)
  if (e?.promise) return e.promise as Promise<T>
  const promise = api<T>(path).then(
    (data) => {
      cache.set(path, { data, at: Date.now() })
      return data
    },
    (err) => {
      cache.delete(path)
      throw err
    },
  )
  cache.set(path, { ...e, promise, at: Date.now() })
  return promise
}

export function peek<T>(path: string): T | undefined {
  return cache.get(path)?.data as T | undefined
}

export function invalidateAll() {
  cache.clear()
  listeners.forEach((l) => l())
}

export function onInvalidate(fn: () => void) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
