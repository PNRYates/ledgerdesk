import { createContext, useContext, useState } from 'react'
import { NavLink, Outlet } from 'react-router-dom'
import type { Status } from '../api'
import { fmtDate, useApi } from '../lib'
import { TxEditor, type EditorTarget } from './TxEditor'

const EditorCtx = createContext<(t: EditorTarget) => void>(() => {})
export const useEditor = () => useContext(EditorCtx)

const NAV = [
  { to: '/', label: 'Overview', icon: 'M3 12l9-8 9 8M5 10v10h14V10' },
  { to: '/accounts', label: 'Accounts', icon: 'M4 6h16M4 12h10M4 18h13' },
  { to: '/transactions', label: 'Transactions', icon: 'M7 7h13M4 7h.01M7 12h13M4 12h.01M7 17h13M4 17h.01' },
  { to: '/reports', label: 'Reports', icon: 'M5 20V10M12 20V4M19 20v-7' },
]

function Icon({ d }: { d: string }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={d} />
    </svg>
  )
}

function ThemeToggle() {
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme ?? 'auto')
  const set = (t: string) => {
    setTheme(t)
    if (t === 'auto') {
      delete document.documentElement.dataset.theme
      localStorage.removeItem('theme')
    } else {
      document.documentElement.dataset.theme = t
      localStorage.setItem('theme', t)
    }
  }
  return (
    <div className="seg" role="group" aria-label="Theme">
      {['auto', 'light', 'dark'].map((t) => (
        <button key={t} aria-pressed={theme === t} onClick={() => set(t)}>
          {t === 'auto' ? 'Auto' : t === 'light' ? 'Light' : 'Dark'}
        </button>
      ))}
    </div>
  )
}

export function Layout() {
  const [editor, setEditor] = useState<EditorTarget | null>(null)
  const { data: status } = useApi<Status>('/api/status')

  return (
    <EditorCtx.Provider value={setEditor}>
      <div className="min-h-screen md:grid md:grid-cols-[14rem_minmax(0,1fr)]">
        <aside className="sticky top-0 hidden h-screen flex-col gap-1 border-r border-line px-3 py-5 md:flex">
          <div className="mb-5 flex items-center gap-2 px-2">
            <img src="/favicon.svg" alt="" className="h-7 w-7" />
            <span className="text-[15px] font-semibold">Ledgerdesk</span>
          </div>
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              end={n.to === '/'}
              className={({ isActive }) =>
                `flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm ${isActive ? 'bg-surface font-medium text-ink shadow-[0_0_0_1px_var(--ring)]' : 'text-ink-2 hover:bg-hov hover:text-ink'}`
              }
            >
              <Icon d={n.icon} /> {n.label}
            </NavLink>
          ))}
          <button className="btn btn-primary mt-4 justify-center" onClick={() => setEditor({ tx: null })}>
            + New transaction
          </button>
          <div className="mt-auto space-y-3 px-1 text-xs text-ink-3">
            {status?.locked && (
              <div className="rounded-lg bg-warn-bg px-2.5 py-2 text-warn-ink">⚠ Open in {status.lockedBy}. Editing is paused until it's closed.</div>
            )}
            {status && (
              <p>
                {status.transactions.toLocaleString()} transactions
                <br />
                Latest: {fmtDate(status.latestDate)}
              </p>
            )}
            <ThemeToggle />
          </div>
        </aside>

        <main className="min-w-0 pb-24 md:pb-10">
          {status?.locked && (
            <div className="bg-warn-bg px-4 py-2 text-center text-sm text-warn-ink md:hidden">⚠ Open in {status.lockedBy}. Editing paused.</div>
          )}
          <Outlet />
        </main>

        {/* Mobile tab bar */}
        <nav className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-5 border-t border-line bg-surface/95 pb-[env(safe-area-inset-bottom)] backdrop-blur md:hidden">
          {NAV.slice(0, 2).map((n) => (
            <NavLink key={n.to} to={n.to} end={n.to === '/'} className={({ isActive }) => `flex flex-col items-center gap-0.5 py-2 text-[11px] ${isActive ? 'text-ink' : 'text-ink-3'}`}>
              <Icon d={n.icon} />
              {n.label}
            </NavLink>
          ))}
          <button className="flex flex-col items-center justify-center" onClick={() => setEditor({ tx: null })} aria-label="New transaction">
            <span className="flex h-9 w-9 items-center justify-center rounded-full bg-ink text-xl leading-none text-surface">+</span>
          </button>
          {NAV.slice(2).map((n) => (
            <NavLink key={n.to} to={n.to} className={({ isActive }) => `flex flex-col items-center gap-0.5 py-2 text-[11px] ${isActive ? 'text-ink' : 'text-ink-3'}`}>
              <Icon d={n.icon} />
              {n.label}
            </NavLink>
          ))}
        </nav>
      </div>
      {editor && (
        <TxEditor
          key={JSON.stringify(editor.tx) + (editor.copyFrom?.guid ?? '')}
          target={editor}
          // A delayed save must not close a different draft opened in the meantime.
          onClose={() => setEditor((current) => (current === editor ? null : current))}
        />
      )}
    </EditorCtx.Provider>
  )
}

export function PageHeader({ title, sub, children }: { title: React.ReactNode; sub?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-3 px-4 pt-6 pb-4 md:px-8 md:pt-8">
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {sub && <div className="mt-1 text-sm text-ink-2">{sub}</div>}
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </header>
  )
}

export function Card({ title, sub, action, children, className = '' }: { title?: React.ReactNode; sub?: React.ReactNode; action?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <section className={`card p-4 md:p-5 ${className}`}>
      {(title || action) && (
        <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
          <div>
            {title && <h2 className="text-sm font-semibold">{title}</h2>}
            {sub && <p className="mt-0.5 text-xs text-ink-2">{sub}</p>}
          </div>
          {action}
        </div>
      )}
      {children}
    </section>
  )
}
