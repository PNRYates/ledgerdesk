import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { cached, onInvalidate, peek } from './api'

const aud = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' })
const audWhole = new Intl.NumberFormat('en-AU', {
  style: 'currency',
  currency: 'AUD',
  maximumFractionDigits: 0,
})

export function money(n: number | null | undefined, opts: { whole?: boolean; sign?: boolean } = {}) {
  if (n === null || n === undefined) return ''
  const v = Object.is(n, -0) ? 0 : n
  const s = (opts.whole ? audWhole : aud).format(Math.abs(v))
  if (v < 0) return `−${s}`
  if (opts.sign && v > 0) return `+${s}`
  return s
}

export function compact(n: number) {
  const a = Math.abs(n)
  const sign = n < 0 ? '−' : ''
  if (a >= 1_000_000) return `${sign}$${+(a / 1_000_000).toFixed(1)}M`
  if (a >= 10_000) return `${sign}$${Math.round(a / 1000)}K`
  return `${sign}$${a.toLocaleString('en-AU', { maximumFractionDigits: 0 })}`
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function fmtDate(iso: string, opts: { year?: boolean } = {}) {
  const [y, m, d] = iso.split('-').map(Number)
  const showYear = opts.year ?? true
  return `${d} ${MONTHS[m - 1]}${showYear ? ` ${y}` : ''}`
}

export function fmtMonth(ym: string, long = false) {
  const [y, m] = ym.split('-').map(Number)
  return long ? `${MONTHS[m - 1]} ${y}` : MONTHS[m - 1]
}

export function todayISO() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function addDays(iso: string, n: number) {
  const [y, m, d] = iso.split('-').map(Number)
  const dt = new Date(y, m - 1, d + n)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
}

export function monthStart(iso: string, back = 0) {
  const [y, m] = iso.split('-').map(Number)
  const dt = new Date(y, m - 1 - back, 1)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-01`
}

export function monthEnd(iso: string) {
  const [y, m] = iso.split('-').map(Number)
  const dt = new Date(y, m, 0)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
}

export type Period = { key: string; label: string; start: string; end: string }

export function periods(today = todayISO()): Period[] {
  const y = today.slice(0, 4)
  const lastStart = monthStart(today, 1)
  // Australian financial year starts 1 July.
  const m = Number(today.slice(5, 7))
  const fyStart = m >= 7 ? `${y}-07-01` : `${Number(y) - 1}-07-01`
  return [
    { key: '30d', label: 'Last 30 days', start: addDays(today, -29), end: today },
    { key: 'month', label: 'This month', start: monthStart(today), end: today },
    { key: 'last', label: 'Last month', start: lastStart, end: monthEnd(lastStart) },
    { key: '3m', label: '3 months', start: monthStart(today, 2), end: today },
    { key: 'fy', label: 'Financial year', start: fyStart, end: today },
    { key: '12m', label: '12 months', start: monthStart(today, 11), end: today },
    { key: 'all', label: 'All time', start: '2000-01-01', end: today },
  ]
}

/** Fetch with a shared cache; shows cached data straight away and refreshes after edits. */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | undefined>(() => (path ? peek<T>(path) : undefined))
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  useEffect(() => onInvalidate(() => setTick((t) => t + 1)), [])
  useEffect(() => {
    if (!path) return
    let live = true
    const p = peek<T>(path)
    if (p !== undefined) setData(p)
    cached<T>(path).then(
      (d) => live && (setData(d), setError(null)),
      (e) => live && setError(e.message),
    )
    return () => {
      live = false
    }
  }, [path, tick])
  const reload = useCallback(() => setTick((t) => t + 1), [])
  return { data, error, reload }
}

export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [w, setW] = useState(0)
  useLayoutEffect(() => {
    if (!ref.current) return
    const ro = new ResizeObserver(([e]) => setW(Math.floor(e.contentRect.width)))
    ro.observe(ref.current)
    setW(Math.floor(ref.current.getBoundingClientRect().width))
    return () => ro.disconnect()
  }, [])
  return [ref, w] as const
}

/** Round numbers for a y axis: returns ticks from a "nice" step. */
export function niceTicks(min: number, max: number, count = 4) {
  if (min === max) {
    max = min + 1
  }
  const span = max - min
  const raw = span / count
  const mag = Math.pow(10, Math.floor(Math.log10(raw)))
  const norm = raw / mag
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag
  const lo = Math.floor(min / step) * step
  const hi = Math.ceil(max / step) * step
  const ticks = []
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 100) / 100)
  return ticks
}

export function axisLabel(v: number, maxAbs: number) {
  if (maxAbs >= 10_000) return compact(v)
  return `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-AU', { maximumFractionDigits: 0 })}`
}

export function leaf(path: string) {
  const i = path.lastIndexOf(':')
  return i < 0 ? path : path.slice(i + 1)
}

export function parentPath(path: string) {
  const i = path.lastIndexOf(':')
  return i < 0 ? '' : path.slice(0, i)
}
