import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { NavLink, Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { getSession, logout, onSessionChange, type Realm } from '../api'

export function useSession(realm: Realm) {
  return useSyncExternalStore(onSessionChange, () => localStorage.getItem(realm === 'portal' ? 'sudocloud.portal.session' : 'sudocloud.console.session'))
    ? getSession(realm)
    : null
}

/** Loads data once (and on `reload()`); keeps the last value while reloading. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [state, setState] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: true })
  const [version, setVersion] = useState(0)
  useEffect(() => {
    let active = true
    setState(previous => ({ ...previous, loading: true }))
    load().then(
      data => active && setState({ data, loading: false }),
      (error: unknown) => active && setState(previous => ({ ...previous, error: error instanceof Error ? error.message : String(error), loading: false })),
    )
    return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, ...deps])
  const reload = useCallback(() => setVersion(value => value + 1), [])
  return { ...state, reload }
}

export function Card({ title, actions, children, className = '' }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`card ${className}`}>
      {(title || actions) && <header className="card-header"><h2>{title}</h2><div className="card-actions">{actions}</div></header>}
      {children}
    </section>
  )
}

export function Button({ variant = 'primary', busy, children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'danger' | 'ghost'; busy?: boolean }) {
  return <button {...props} className={`btn btn-${variant} ${props.className ?? ''}`} disabled={props.disabled || busy}>{busy ? <span className="spinner" aria-hidden /> : null}{children}</button>
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return <label className="field"><span className="field-label">{label}</span>{children}{hint ? <span className="field-hint">{hint}</span> : null}</label>
}

export function Notice({ tone = 'info', children }: { tone?: 'info' | 'error' | 'success' | 'warning'; children: ReactNode }) {
  return <div className={`notice notice-${tone}`} role={tone === 'error' ? 'alert' : 'status'}>{children}</div>
}

export function Loading() {
  return <div className="loading"><span className="spinner" aria-hidden /> 加载中…</div>
}

export function Badge({ tone = 'neutral', children }: { tone?: 'neutral' | 'good' | 'warn' | 'bad'; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>
}

export function Modal({ title, children, onClose, footer }: { title: string; children: ReactNode; onClose: () => void; footer?: ReactNode }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <header><h3>{title}</h3><button className="icon-btn" onClick={onClose} aria-label="关闭">×</button></header>
        <div className="modal-body">{children}</div>
        {footer ? <footer>{footer}</footer> : null}
      </div>
    </div>
  )
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return <div className="stat"><div className="stat-label">{label}</div><div className="stat-value">{value}</div>{hint ? <div className="stat-hint">{hint}</div> : null}</div>
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>
}

function Brand({ suffix }: { suffix?: string }) {
  return <div className="brand"><span className="brand-mark" aria-hidden>S</span><span>SudoCloud</span>{suffix ? <span className="brand-suffix">{suffix}</span> : null}</div>
}

export function RequireSession({ realm }: { realm: Realm }) {
  const session = useSession(realm)
  const location = useLocation()
  if (!session) {
    const next = encodeURIComponent(location.pathname + location.search)
    return <Navigate to={realm === 'portal' ? `/login?next=${next}` : `/console/login?next=${next}`} replace />
  }
  return <Outlet />
}

export function Shell({ realm, links }: { realm: Realm; links: Array<{ to: string; label: string; end?: boolean }> }) {
  const session = useSession(realm)
  const navigate = useNavigate()
  return (
    <div className="shell">
      <aside className="sidebar">
        <Brand suffix={realm === 'console' ? '运营后台' : undefined} />
        <nav>
          {links.map(link => <NavLink key={link.to} to={link.to} end={link.end} className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>{link.label}</NavLink>)}
        </nav>
        <div className="sidebar-footer">
          <div className="who">{session?.nickname || session?.phone}</div>
          <button className="link-btn" onClick={() => { void logout(realm).then(() => navigate(realm === 'portal' ? '/login' : '/console/login')) }}>退出登录</button>
        </div>
      </aside>
      <main className="content"><Outlet /></main>
    </div>
  )
}

export function AuthFrame({ title, subtitle, children, suffix }: { title: string; subtitle?: ReactNode; children: ReactNode; suffix?: string }) {
  return (
    <div className="auth-frame">
      <div className="auth-card">
        <Brand suffix={suffix} />
        <h1>{title}</h1>
        {subtitle ? <p className="muted">{subtitle}</p> : null}
        {children}
      </div>
    </div>
  )
}

export function CopyButton({ value, label = '复制' }: { value: string | (() => Promise<string> | string); label?: string }) {
  const [state, setState] = useState<'idle' | 'done' | 'error'>('idle')
  return (
    <Button variant="secondary" onClick={async () => {
      try {
        await navigator.clipboard.writeText(typeof value === 'string' ? value : await value())
        setState('done')
      } catch {
        setState('error')
      }
      setTimeout(() => setState('idle'), 1800)
    }}>{state === 'done' ? '已复制' : state === 'error' ? '复制失败' : label}</Button>
  )
}
