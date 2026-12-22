import { useMemo, useState } from 'react'
import { axisLabel, fmtDate, fmtMonth, money, niceTicks, useWidth } from '../lib'

type Pt = { x: string; y: number }

function Tooltip({ left, top, children, width }: { left: number; top: number; width: number; children: React.ReactNode }) {
  const flip = left > width - 170
  return (
    <div
      className="pointer-events-none absolute z-10 rounded-lg bg-surface px-3 py-2 text-xs shadow-lg ring-1 ring-ringc"
      style={{ left: flip ? undefined : left + 12, right: flip ? width - left + 12 : undefined, top }}
    >
      {children}
    </div>
  )
}

/** Single-series line with a light wash, crosshair and tooltip. Dates are ISO yyyy-mm-dd. */
export function LineChart({
  data,
  height = 220,
  label,
}: {
  data: Pt[]
  height?: number
  label: string
}) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const [hover, setHover] = useState<number | null>(null)
  const pad = { l: 52, r: 16, t: 12, b: 26 }
  const w = Math.max(width - pad.l - pad.r, 10)
  const h = height - pad.t - pad.b

  const geo = useMemo(() => {
    if (!data.length) return null
    const ys = data.map((d) => d.y)
    const ticks = niceTicks(Math.min(0, ...ys), Math.max(0, ...ys), 4)
    const lo = ticks[0]
    const hi = ticks[ticks.length - 1]
    const t0 = Date.parse(data[0].x)
    const t1 = Date.parse(data[data.length - 1].x)
    const sx = (x: string) => (t1 === t0 ? w / 2 : ((Date.parse(x) - t0) / (t1 - t0)) * w)
    const sy = (y: number) => h - ((y - lo) / (hi - lo || 1)) * h
    const pts = data.map((d) => [sx(d.x), sy(d.y)] as const)
    const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('')
    const area = `${line}L${pts[pts.length - 1][0].toFixed(1)},${sy(0)}L${pts[0][0].toFixed(1)},${sy(0)}Z`
    // x labels: one per year if long, else every few months
    const years = new Set(data.map((d) => d.x.slice(0, 4)))
    const xl: { x: number; t: string }[] = []
    if (years.size > 2) {
      for (const y of years) {
        const first = data.find((d) => d.x.startsWith(y))!
        const x = sx(first.x)
        // Skip a label that would collide with the previous one (e.g. a part year at the start).
        if (xl.length && x - xl[xl.length - 1].x < 44) xl.pop()
        xl.push({ x, t: y })
      }
    } else {
      const every = Math.max(1, Math.ceil(data.length / Math.max(2, Math.floor(w / 70))))
      data.forEach((d, i) => {
        if (i % every === 0) xl.push({ x: sx(d.x), t: fmtMonth(d.x.slice(0, 7)) })
      })
    }
    return { ticks, sy, pts, line, area, xl, maxAbs: Math.max(...ticks.map(Math.abs)) }
  }, [data, w, h])

  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    if (!geo) return
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left
    let best = 0
    geo.pts.forEach(([px], i) => {
      if (Math.abs(px - x) < Math.abs(geo.pts[best][0] - x)) best = i
    })
    setHover(best)
  }

  return (
    <div ref={ref} className="relative w-full" style={{ height }}>
      {geo && width > 0 && (
        <svg width={width} height={height} role="img" aria-label={label}>
          <g transform={`translate(${pad.l},${pad.t})`}>
            {geo.ticks.map((t) => (
              <g key={t}>
                <line x1={0} x2={w} y1={geo.sy(t)} y2={geo.sy(t)} stroke={t === 0 ? 'var(--axis)' : 'var(--line)'} />
                <text x={-8} y={geo.sy(t)} dy="0.32em" textAnchor="end" className="num fill-ink-2 text-[11px]">
                  {axisLabel(t, geo.maxAbs)}
                </text>
              </g>
            ))}
            {geo.xl.map((l, i) => (
              <text key={i} x={l.x} y={h + 18} textAnchor={i === 0 ? 'start' : 'middle'} className="fill-ink-2 text-[11px]">
                {l.t}
              </text>
            ))}
            <path d={geo.area} fill="var(--s1-wash)" />
            <path d={geo.line} fill="none" stroke="var(--s1)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            {/* end marker */}
            <circle
              cx={geo.pts[geo.pts.length - 1][0]}
              cy={geo.pts[geo.pts.length - 1][1]}
              r={4}
              fill="var(--s1)"
              stroke="var(--surface)"
              strokeWidth={2}
            />
            {hover !== null && (
              <g>
                <line x1={geo.pts[hover][0]} x2={geo.pts[hover][0]} y1={0} y2={h} stroke="var(--axis)" />
                <circle cx={geo.pts[hover][0]} cy={geo.pts[hover][1]} r={5} fill="var(--s1)" stroke="var(--surface)" strokeWidth={2} />
              </g>
            )}
            <rect
              width={w}
              height={h}
              fill="transparent"
              onPointerMove={onMove}
              onPointerDown={onMove}
              onPointerLeave={() => setHover(null)}
            />
          </g>
        </svg>
      )}
      {geo && hover !== null && (
        <Tooltip left={pad.l + geo.pts[hover][0]} top={Math.max(0, pad.t + geo.pts[hover][1] - 46)} width={width}>
          <div className="text-ink-2">{fmtDate(data[hover].x)}</div>
          <div className="num text-sm font-semibold text-ink">{money(data[hover].y)}</div>
        </Tooltip>
      )}
    </div>
  )
}

/** Grouped columns for two series sharing one $ axis. */
export function ColumnChart({
  data,
  series,
  height = 220,
  label,
  onSelect,
}: {
  data: { key: string; label: string; values: number[] }[]
  series: { name: string; color: string }[]
  height?: number
  label: string
  onSelect?: (key: string) => void
}) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const [hover, setHover] = useState<number | null>(null)
  const pad = { l: 52, r: 8, t: 12, b: 26 }
  const w = Math.max(width - pad.l - pad.r, 10)
  const h = height - pad.t - pad.b
  const all = data.flatMap((d) => d.values)
  const ticks = niceTicks(Math.min(0, ...all), Math.max(0, ...all, 1), 4)
  const lo = ticks[0]
  const hi = ticks[ticks.length - 1]
  const sy = (y: number) => h - ((y - lo) / (hi - lo || 1)) * h
  const band = w / Math.max(data.length, 1)
  const n = series.length
  const bw = Math.min(20, Math.max(4, (band * 0.72 - (n - 1) * 2) / n))
  const group = n * bw + (n - 1) * 2
  const maxAbs = Math.max(...ticks.map(Math.abs))
  const r = Math.min(4, bw / 2)

  const bar = (x: number, v: number) => {
    const y0 = sy(0)
    const y1 = sy(v)
    const top = Math.min(y0, y1)
    const ht = Math.abs(y1 - y0)
    if (ht < 0.5) return ''
    const rr = Math.min(r, ht)
    // rounded at the data end, square at the baseline
    if (v >= 0)
      return `M${x},${y0}V${top + rr}Q${x},${top} ${x + rr},${top}H${x + bw - rr}Q${x + bw},${top} ${x + bw},${top + rr}V${y0}Z`
    return `M${x},${y0}V${top + ht - rr}Q${x},${top + ht} ${x + rr},${top + ht}H${x + bw - rr}Q${x + bw},${top + ht} ${x + bw},${top + ht - rr}V${y0}Z`
  }

  return (
    <div ref={ref} className="relative w-full" style={{ height }}>
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label={label}>
          <g transform={`translate(${pad.l},${pad.t})`}>
            {ticks.map((t) => (
              <g key={t}>
                <line x1={0} x2={w} y1={sy(t)} y2={sy(t)} stroke={t === 0 ? 'var(--axis)' : 'var(--line)'} />
                <text x={-8} y={sy(t)} dy="0.32em" textAnchor="end" className="num fill-ink-2 text-[11px]">
                  {axisLabel(t, maxAbs)}
                </text>
              </g>
            ))}
            {data.map((d, i) => {
              const gx = i * band + (band - group) / 2
              const every = Math.max(1, Math.ceil(34 / band))
              const showLabel = (data.length - 1 - i) % every === 0
              return (
                <g key={d.key}>
                  {hover === i && <rect x={i * band} y={0} width={band} height={h} fill="var(--hover)" rx={4} />}
                  {d.values.map((v, j) => (
                    <path key={j} d={bar(gx + j * (bw + 2), v)} fill={series[j].color} />
                  ))}
                  {showLabel && (
                    <text x={i * band + band / 2} y={h + 18} textAnchor="middle" className="fill-ink-2 text-[11px]">
                      {d.label}
                    </text>
                  )}
                  <rect
                    x={i * band}
                    y={0}
                    width={band}
                    height={h}
                    fill="transparent"
                    style={{ cursor: onSelect ? 'pointer' : undefined }}
                    onPointerEnter={() => setHover(i)}
                    onPointerDown={() => setHover(i)}
                    onPointerLeave={() => setHover(null)}
                    onClick={() => onSelect?.(d.key)}
                  />
                </g>
              )
            })}
          </g>
        </svg>
      )}
      {hover !== null && data[hover] && (
        <Tooltip left={pad.l + hover * band + band / 2} top={4} width={width}>
          <div className="mb-1 text-ink-2">{fmtMonth(data[hover].key, true)}</div>
          {series.map((s, j) => (
            <div key={s.name} className="flex items-center gap-2">
              <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: s.color }} />
              <span className="text-ink-2">{s.name}</span>
              <span className="num ml-auto pl-4 font-medium text-ink">{money(data[hover].values[j])}</span>
            </div>
          ))}
        </Tooltip>
      )}
    </div>
  )
}

export function Legend({ items }: { items: { name: string; color: string }[] }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-2">
      {items.map((i) => (
        <span key={i.name} className="inline-flex items-center gap-1.5">
          <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: i.color }} />
          {i.name}
        </span>
      ))}
    </div>
  )
}

/** Horizontal bars as a list: name, bar, value at the tip. */
export function BarList({
  items,
  onSelect,
  positiveTotal = 0,
}: {
  items: { key: string; name: string; value: number; sub?: string }[]
  onSelect?: (key: string) => void
  positiveTotal?: number
}) {
  const max = Math.max(...items.map((i) => Math.abs(i.value)), 1)
  const pos = items.filter((i) => i.value >= 0)
  const neg = items.filter((i) => i.value < 0)
  return (
    <ul className="space-y-1">
      {[...pos, ...neg].map((i) => (
        <li key={i.key}>
          <button
            className="group grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-lg px-2 py-1.5 text-left hover:bg-hov"
            onClick={() => onSelect?.(i.key)}
          >
            <span className="truncate text-sm">
              {i.name}
              {i.sub && <span className="ml-2 text-xs text-ink-3">{i.sub}</span>}
              {i.value < 0 && <span className="ml-2 text-xs text-ink-3">refunded</span>}
            </span>
            <span className="num text-sm font-medium">
              {money(i.value)}
              {positiveTotal > 0 ? (
                <span className="ml-2 inline-block w-9 text-right text-xs font-normal text-ink-3">
                  {i.value >= 0 ? `${Math.round((i.value / positiveTotal) * 100)}%` : ''}
                </span>
              ) : null}
            </span>
            <span className="col-span-2 mt-1 block h-1.5 w-full">
              <span
                className="block h-1.5 rounded-r-[4px]"
                style={{ width: `${Math.max(1, (Math.abs(i.value) / max) * 100)}%`, background: i.value < 0 ? 'var(--axis)' : 'var(--s1)' }}
              />
            </span>
          </button>
        </li>
      ))}
    </ul>
  )
}
