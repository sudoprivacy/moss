/** SudoCloud HTTP client. Customer and operator sessions are kept apart. */

export type Realm = 'portal' | 'console'

interface StoredSession {
  accessToken: string
  refreshToken: string
  expiresAt: number
  phone: string
  nickname: string | null
  role: string
}

const STORAGE_KEY: Record<Realm, string> = { portal: 'sudocloud.portal.session', console: 'sudocloud.console.session' }
const DEVICE_ID: Record<Realm, string> = { portal: 'web-portal', console: 'web-console' }
const listeners = new Set<() => void>()

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly body?: unknown) {
    super(message)
    this.name = 'ApiError'
  }
}

export function getSession(realm: Realm): StoredSession | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY[realm])
    return raw ? JSON.parse(raw) as StoredSession : null
  } catch {
    return null
  }
}

function setSession(realm: Realm, session: StoredSession | null): void {
  if (session) localStorage.setItem(STORAGE_KEY[realm], JSON.stringify(session))
  else localStorage.removeItem(STORAGE_KEY[realm])
  listeners.forEach(listener => listener())
}

export function onSessionChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function storeLogin(realm: Realm, data: {
  access_token: string
  refresh_token: string
  expires_in: number
  user?: { phone?: string; nickname?: string | null; role?: string }
}): void {
  setSession(realm, {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + data.expires_in * 1000,
    phone: data.user?.phone ?? '',
    nickname: data.user?.nickname ?? null,
    role: data.user?.role ?? 'USER',
  })
}

export async function logout(realm: Realm): Promise<void> {
  const session = getSession(realm)
  setSession(realm, null)
  if (!session) return
  await fetch('/api/v1/auth/logout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.accessToken}`, 'X-Device-Id': DEVICE_ID[realm] },
    body: JSON.stringify({ refresh_token: session.refreshToken }),
  }).catch(() => undefined)
}

let refreshing: Partial<Record<Realm, Promise<boolean>>> = {}

async function refresh(realm: Realm): Promise<boolean> {
  const session = getSession(realm)
  if (!session) return false
  refreshing[realm] ??= (async () => {
    try {
      const response = await fetch('/api/v1/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-Id': DEVICE_ID[realm] },
        body: JSON.stringify({ refresh_token: session.refreshToken }),
      })
      const body = await response.json() as { success?: boolean; access_token?: string; refresh_token?: string; expires_in?: number }
      if (!response.ok || !body.success || !body.access_token || !body.refresh_token) {
        setSession(realm, null)
        return false
      }
      setSession(realm, { ...session, accessToken: body.access_token, refreshToken: body.refresh_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 })
      return true
    } finally {
      refreshing = { ...refreshing, [realm]: undefined }
    }
  })()
  return refreshing[realm]!
}

export interface RequestOptions {
  method?: string
  body?: unknown
  realm?: Realm
  idempotent?: boolean
  anonymous?: boolean
}

/** Calls the API and returns `data` from the `{ success, data, msg }` envelope (or the raw body if there is none). */
export async function api<T = unknown>(path: string, options: RequestOptions = {}): Promise<T> {
  const realm = options.realm ?? 'portal'
  const attempt = async (): Promise<Response> => {
    const session = options.anonymous ? null : getSession(realm)
    if (session && session.expiresAt - Date.now() < 30_000) await refresh(realm)
    const current = options.anonymous ? null : getSession(realm)
    const headers: Record<string, string> = { 'X-Device-Id': DEVICE_ID[realm] }
    if (options.body !== undefined) headers['Content-Type'] = 'application/json'
    if (current) headers.Authorization = `Bearer ${current.accessToken}`
    if (options.idempotent) headers['Idempotency-Key'] = crypto.randomUUID()
    return fetch(path, { method: options.method ?? 'GET', headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) })
  }
  let response = await attempt()
  if (response.status === 401 && !options.anonymous && getSession(realm) && await refresh(realm)) response = await attempt()
  const text = await response.text()
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  const envelope = body as { success?: boolean; msg?: string; message?: string; data?: unknown; error_description?: string } | null
  if (!response.ok || envelope?.success === false) {
    if (response.status === 401 && !options.anonymous) setSession(realm, null)
    const message = envelope?.msg || envelope?.message || envelope?.error_description || `请求失败（HTTP ${response.status}）`
    throw new ApiError(response.status, message, body)
  }
  return (envelope && typeof envelope === 'object' && 'data' in envelope ? envelope.data : body) as T
}

/** Login endpoints return extra fields next to `success`, so they are read whole. */
export async function rawPost(path: string, body: unknown, realm: Realm): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Device-Id': DEVICE_ID[realm] },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, unknown> }
}

export const formatUsd = (value: number | null | undefined, digits = 2) => (
  value == null ? '—' : `$${value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: Math.max(digits, 4) })}`
)

export const formatDate = (value: number | string | null | undefined) => {
  if (value == null || value === '') return '—'
  const date = typeof value === 'number' ? new Date(value) : new Date(value.includes('T') || value.includes('Z') ? value : value.replace(' ', 'T') + 'Z')
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString('zh-CN', { hour12: false })
}
