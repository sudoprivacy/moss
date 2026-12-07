import { existsSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { DbDriver } from '../db/driver.js'
import type { SudorouterKeyPort } from '../billing/sudorouterAdapter.js'
import { SecretVault } from './secretVault.js'
import { openSudocloudStore } from './store.js'

/**
 * One-time move of a moss deployment (agent.sudoprivacy.com) to SudoCloud.
 *
 * 1. Database: moss and SudoCloud share table names and columns, so the moss
 *    SQLite file becomes the SudoCloud database (a consistent `VACUUM INTO`
 *    copy). This happens only when SudoCloud has no database yet; a database
 *    SudoCloud created itself is never overwritten.
 * 2. Keys: moss kept each customer's SudoRouter key in its Nexus vault, which
 *    SudoCloud does not use. Keys are read through the moss admin API and
 *    written to SudoCloud's encrypted vault, after the router confirms the key
 *    belongs to that customer's router account.
 *
 * Re-running is safe: the database step is recorded and skipped, and only
 * customers still without a key in SudoCloud are fetched. A key already in
 * SudoCloud (for example after a reset) is never replaced.
 */

export const MIGRATIONS_DDL = `
CREATE TABLE IF NOT EXISTS sudocloud_migrations (
  name TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  completed_at BIGINT NOT NULL,
  details TEXT NOT NULL
)`

const TOKEN_NAMESPACE = 'moss:sudorouter-users'
const DATABASE_STEP = 'moss-database'
const KEYS_STEP = 'moss-keys'

export interface MossKeySource {
  /** The customer's SudoRouter key as moss holds it. */
  fetchKey(userId: string, orgId: string): Promise<string>
}

export interface MigrationReport {
  database: 'copied' | 'already-migrated'
  keys: { total: number; imported: number; alreadyPresent: number; failed: Array<{ userId: string; reason: string }> }
  dryRun: boolean
}

export class MigrationError extends Error {}

export async function migrateMoss(input: {
  mossDatabase: string
  targetDatabase: string
  secretKey: Buffer
  router: Pick<SudorouterKeyPort, 'listTokens'>
  keys: MossKeySource | null
  dryRun?: boolean
  log?: (line: string) => void
  clock?: () => number
}): Promise<MigrationReport> {
  const log = input.log ?? (() => undefined)
  const now = input.clock ?? Date.now
  const source = resolve(input.mossDatabase)
  const target = resolve(input.targetDatabase)
  if (source === target) throw new MigrationError('源数据库和目标数据库不能是同一个文件')
  if (!existsSync(source)) throw new MigrationError(`找不到 moss 数据库：${source}`)

  let database: MigrationReport['database']
  if (existsSync(target)) {
    const marker = readMarker(target, DATABASE_STEP)
    if (!marker) {
      throw new MigrationError(`目标数据库已存在且不是由迁移生成的，拒绝覆盖：${target}`)
    }
    if (marker.source !== source) log(`注意：数据库此前从 ${marker.source} 迁移，本次只补齐 Key`)
    database = 'already-migrated'
    log('数据库已迁移过，跳过复制')
  } else if (input.dryRun) {
    database = 'copied'
    log(`（演练）将复制 ${source} → ${target}`)
  } else {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const reader = new DatabaseSync(source, { readOnly: true })
    try {
      reader.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`)
    } finally {
      reader.close()
    }
    database = 'copied'
    log(`已复制数据库 ${source} → ${target}`)
  }

  if (input.dryRun && database === 'copied') {
    return { database, keys: { total: 0, imported: 0, alreadyPresent: 0, failed: [] }, dryRun: true }
  }

  const store = openSudocloudStore(target)
  try {
    const driver = store.auth.driver
    await driver.exec(MIGRATIONS_DDL)
    if (database === 'copied') {
      await driver.run(
        'INSERT INTO sudocloud_migrations (name, source, completed_at, details) VALUES (?, ?, ?, ?) ON CONFLICT (name) DO NOTHING',
        [DATABASE_STEP, source, now(), JSON.stringify({ copiedTo: target })],
      )
    }
    const vault = new SecretVault(driver, input.secretKey)
    await vault.initialize()
    const keys = await migrateKeys({ driver, vault, router: input.router, source: input.keys, dryRun: Boolean(input.dryRun), log })
    if (!input.dryRun) {
      await driver.run(`
        INSERT INTO sudocloud_migrations (name, source, completed_at, details) VALUES (?, ?, ?, ?)
        ON CONFLICT (name) DO UPDATE SET completed_at = excluded.completed_at, details = excluded.details`,
      [KEYS_STEP, source, now(), JSON.stringify({ ...keys, failed: keys.failed.length })])
    }
    return { database, keys, dryRun: Boolean(input.dryRun) }
  } finally {
    store.close()
  }
}

async function migrateKeys(input: {
  driver: DbDriver
  vault: SecretVault
  router: Pick<SudorouterKeyPort, 'listTokens'>
  source: MossKeySource | null
  dryRun: boolean
  log: (line: string) => void
}): Promise<MigrationReport['keys']> {
  const accounts = await input.driver.all<{ owner_id: string; external_account_id: string; org_id: string | null }>(`
    SELECT a.owner_id, a.external_account_id, u.org_id
    FROM billing_external_accounts a LEFT JOIN users u ON u.id = a.owner_id
    WHERE a.provider = 'sudorouter' AND a.owner_type = 'user' AND a.token_secret_ref IS NOT NULL
    ORDER BY a.owner_id`)
  const report: MigrationReport['keys'] = { total: accounts.length, imported: 0, alreadyPresent: 0, failed: [] }
  for (const account of accounts) {
    if (!account.org_id) {
      report.failed.push({ userId: account.owner_id, reason: '用户已不存在' })
      continue
    }
    const subject = `org:${account.org_id}`
    if ((await input.vault.getSecret(TOKEN_NAMESPACE, account.owner_id, subject))?.value) {
      report.alreadyPresent += 1
      continue
    }
    if (!input.source) {
      report.failed.push({ userId: account.owner_id, reason: '未提供 moss 管理接口，无法读取 Key' })
      continue
    }
    try {
      const key = (await input.source.fetchKey(account.owner_id, account.org_id)).trim()
      if (!key) throw new Error('moss 返回空 Key')
      const tokens = await input.router.listTokens(account.external_account_id)
      if (!tokens.some(token => maskMatches(token.maskedKey, key))) {
        throw new Error('Key 与该客户的 SudoRouter 账户不匹配')
      }
      if (!input.dryRun) await input.vault.putSecret(TOKEN_NAMESPACE, account.owner_id, key, subject)
      report.imported += 1
    } catch (error) {
      report.failed.push({ userId: account.owner_id, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  input.log(`Key：共 ${report.total} 个，${input.dryRun ? '可导入' : '已导入'} ${report.imported}，已存在 ${report.alreadyPresent}，失败 ${report.failed.length}`)
  return report
}

/** The router masks keys as a visible prefix and suffix around asterisks. */
export function maskMatches(masked: string, key: string): boolean {
  const raw = key.startsWith('sk-') ? key.slice(3) : key
  const shown = masked.startsWith('sk-') ? masked.slice(3) : masked
  const match = shown.match(/^([^*]*)\*+([^*]*)$/)
  if (!match) return shown === raw
  const [, prefix, suffix] = match
  return Boolean(prefix || suffix) && raw.startsWith(prefix!) && raw.endsWith(suffix!) && raw.length >= prefix!.length + suffix!.length
}

function readMarker(path: string, name: string): { source: string } | null {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sudocloud_migrations'").get()
    if (!table) return null
    const row = db.prepare('SELECT source FROM sudocloud_migrations WHERE name = ?').get(name) as { source: string } | undefined
    return row ?? null
  } finally {
    db.close()
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/**
 * Reads keys through the moss admin API: sign in as a super admin, switch into
 * each customer's organization (the copy endpoint is organization-scoped), and
 * copy the key. Every copy is recorded in the moss audit log.
 */
export function mossAdminKeySource(options: { baseUrl: string; username: string; password: string; fetch?: FetchLike }): MossKeySource {
  const fetchImpl = options.fetch ?? ((url, init) => fetch(url, init))
  const base = options.baseUrl.replace(/\/+$/, '')
  const orgTokens = new Map<string, string>()
  let session: string | null = null
  const call = async (path: string, body: unknown, token?: string) => {
    const response = await fetchImpl(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    })
    const text = await response.text()
    let parsed: Record<string, unknown> = {}
    try { parsed = text ? JSON.parse(text) as Record<string, unknown> : {} } catch { /* reported below */ }
    if (!response.ok) throw new Error(`moss ${path} 返回 HTTP ${response.status}: ${String(parsed.error ?? parsed.message ?? text).slice(0, 160)}`)
    return parsed
  }
  const accessToken = (value: Record<string, unknown>) => {
    const token = value.access_token ?? (value.data as Record<string, unknown> | undefined)?.access_token
    if (typeof token !== 'string' || !token) throw new Error('moss 未返回 access_token')
    return token
  }
  return {
    async fetchKey(userId, orgId) {
      session ??= accessToken(await call('/api/v1/moss/auth/login', { username: options.username, password: options.password }))
      let token = orgTokens.get(orgId)
      if (!token) {
        token = accessToken(await call('/api/v1/auth/switch-org', { org_id: orgId }, session))
        orgTokens.set(orgId, token)
      }
      const copied = await call(`/api/v1/users/${encodeURIComponent(userId)}/sudorouter-key/copy`, {}, token)
      if (typeof copied.key !== 'string') throw new Error('moss 未返回 Key')
      return copied.key
    },
  }
}
