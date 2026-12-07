import { createHash, randomBytes, randomInt } from 'node:crypto'
import type { DbDriver } from '../db/driver.js'

/**
 * OAuth 2.0 Device Authorization Grant (RFC 8628) for terminal clients such as
 * the SudoCode bootstrap wizard. The terminal never sees an SMS code: the user
 * signs in (or registers with an invitation) in a browser, confirms the request
 * shown with the requesting host, and the terminal's polling receives tokens.
 */

export const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'
export const DEVICE_CODE_TTL_SECONDS = 600
export const DEVICE_POLL_INTERVAL_SECONDS = 5
const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ'
const ALLOWED_CLIENTS = new Set(['sudocode-bootstrap', 'sudocode'])

export const DEVICE_AUTHORIZATION_DDL = `
CREATE TABLE IF NOT EXISTS sudocloud_device_authorizations (
  device_code_hash TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  status TEXT NOT NULL,
  user_id TEXT,
  org_id TEXT,
  requester_ip TEXT,
  requester_agent TEXT,
  requester_host TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  interval_seconds INTEGER NOT NULL,
  last_polled_at BIGINT,
  decided_at BIGINT
)`

export type DeviceAuthorizationStatus = 'pending' | 'approved' | 'denied' | 'consumed'

export class DeviceAuthorizationError extends Error {
  constructor(readonly statusCode: number, readonly error: string, message: string) {
    super(message)
    this.name = 'DeviceAuthorizationError'
  }
}

interface Row extends Record<string, unknown> {
  device_code_hash: string
  user_code: string
  client_id: string
  scope: string
  status: DeviceAuthorizationStatus
  user_id: string | null
  org_id: string | null
  requester_ip: string | null
  requester_agent: string | null
  requester_host: string | null
  created_at: number | string
  expires_at: number | string
  interval_seconds: number | string
  last_polled_at: number | string | null
}

export interface DeviceAuthorizationRequest {
  device_code: string
  user_code: string
  verification_uri: string
  verification_uri_complete: string
  expires_in: number
  interval: number
}

export interface PendingDeviceAuthorization {
  user_code: string
  client_id: string
  scope: string
  status: DeviceAuthorizationStatus
  requester_ip: string | null
  requester_host: string | null
  requester_agent: string | null
  created_at: number
  expires_at: number
}

export class DeviceAuthorizationService {
  constructor(private readonly options: {
    driver: DbDriver
    verificationUri: string
    clock?: () => number
  }) {}

  async initialize(): Promise<void> {
    await this.options.driver.exec(DEVICE_AUTHORIZATION_DDL)
  }

  async request(input: {
    clientId: string
    scope?: string
    requesterIp?: string
    requesterAgent?: string
    requesterHost?: string
  }): Promise<DeviceAuthorizationRequest> {
    if (!ALLOWED_CLIENTS.has(input.clientId)) {
      throw new DeviceAuthorizationError(400, 'invalid_client', '未知的客户端')
    }
    const scope = (input.scope?.trim() || 'runtime')
    if (scope !== 'runtime') throw new DeviceAuthorizationError(400, 'invalid_scope', '不支持的授权范围')
    const now = this.now()
    await this.options.driver.run(
      'DELETE FROM sudocloud_device_authorizations WHERE expires_at < ?', [now - 86_400_000],
    )
    const deviceCode = randomBytes(32).toString('base64url')
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const userCode = generateUserCode()
      try {
        await this.options.driver.run(`
          INSERT INTO sudocloud_device_authorizations (
            device_code_hash, user_code, client_id, scope, status, requester_ip, requester_agent,
            requester_host, created_at, expires_at, interval_seconds
          ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`, [
          hash(deviceCode), userCode, input.clientId, scope,
          clip(input.requesterIp, 64), clip(input.requesterAgent, 200), clip(input.requesterHost, 100),
          now, now + DEVICE_CODE_TTL_SECONDS * 1000, DEVICE_POLL_INTERVAL_SECONDS,
        ])
      } catch {
        continue
      }
      const verificationUri = this.options.verificationUri
      return {
        device_code: deviceCode,
        user_code: formatUserCode(userCode),
        verification_uri: verificationUri,
        verification_uri_complete: `${verificationUri}?code=${encodeURIComponent(formatUserCode(userCode))}`,
        expires_in: DEVICE_CODE_TTL_SECONDS,
        interval: DEVICE_POLL_INTERVAL_SECONDS,
      }
    }
    throw new DeviceAuthorizationError(503, 'temporarily_unavailable', '请稍后重试')
  }

  /** What the confirmation page shows before the signed-in user decides. */
  async lookup(userCode: string): Promise<PendingDeviceAuthorization> {
    const row = await this.byUserCode(userCode)
    if (!row || this.isExpired(row)) throw new DeviceAuthorizationError(404, 'invalid_code', '授权码无效或已过期')
    return {
      user_code: formatUserCode(row.user_code),
      client_id: row.client_id,
      scope: row.scope,
      status: row.status,
      requester_ip: row.requester_ip,
      requester_host: row.requester_host,
      requester_agent: row.requester_agent,
      created_at: Number(row.created_at),
      expires_at: Number(row.expires_at),
    }
  }

  async decide(input: { userCode: string; userId: string; orgId: string; approve: boolean }): Promise<void> {
    const row = await this.byUserCode(input.userCode)
    if (!row || this.isExpired(row)) throw new DeviceAuthorizationError(404, 'invalid_code', '授权码无效或已过期')
    const changed = await this.options.driver.run(`
      UPDATE sudocloud_device_authorizations
      SET status = ?, user_id = ?, org_id = ?, decided_at = ?
      WHERE device_code_hash = ? AND status = 'pending'`, [
      input.approve ? 'approved' : 'denied', input.userId, input.orgId, this.now(), row.device_code_hash,
    ])
    if (changed !== 1) throw new DeviceAuthorizationError(409, 'already_decided', '该授权请求已处理')
  }

  /**
   * Token endpoint polling. Returns the approved user once; afterwards the code
   * is consumed. Errors follow RFC 8628 §3.5.
   */
  async poll(input: { deviceCode: string; clientId: string }): Promise<{ userId: string; orgId: string }> {
    const row = await this.options.driver.get<Row>(
      'SELECT * FROM sudocloud_device_authorizations WHERE device_code_hash = ?', [hash(input.deviceCode)],
    )
    if (!row || row.client_id !== input.clientId) throw new DeviceAuthorizationError(400, 'invalid_grant', '设备码无效')
    if (this.isExpired(row)) throw new DeviceAuthorizationError(400, 'expired_token', '设备码已过期')
    const now = this.now()
    const lastPolled = row.last_polled_at == null ? null : Number(row.last_polled_at)
    const interval = Number(row.interval_seconds)
    await this.options.driver.run(
      'UPDATE sudocloud_device_authorizations SET last_polled_at = ? WHERE device_code_hash = ?', [now, row.device_code_hash],
    )
    if (row.status === 'pending') {
      if (lastPolled !== null && now - lastPolled < interval * 1000) {
        await this.options.driver.run(
          'UPDATE sudocloud_device_authorizations SET interval_seconds = ? WHERE device_code_hash = ?',
          [Math.min(interval + 5, 60), row.device_code_hash],
        )
        throw new DeviceAuthorizationError(400, 'slow_down', '轮询过于频繁')
      }
      throw new DeviceAuthorizationError(400, 'authorization_pending', '等待用户授权')
    }
    if (row.status === 'denied') throw new DeviceAuthorizationError(400, 'access_denied', '用户拒绝了授权')
    if (row.status === 'consumed') throw new DeviceAuthorizationError(400, 'invalid_grant', '设备码已使用')
    const consumed = await this.options.driver.run(`
      UPDATE sudocloud_device_authorizations SET status = 'consumed'
      WHERE device_code_hash = ? AND status = 'approved'`, [row.device_code_hash])
    if (consumed !== 1 || !row.user_id || !row.org_id) {
      throw new DeviceAuthorizationError(400, 'invalid_grant', '设备码已使用')
    }
    return { userId: row.user_id, orgId: row.org_id }
  }

  private byUserCode(userCode: string): Promise<Row | undefined> {
    const normalized = normalizeUserCode(userCode)
    if (normalized.length !== 8) return Promise.resolve(undefined)
    return this.options.driver.get<Row>(
      'SELECT * FROM sudocloud_device_authorizations WHERE user_code = ?', [normalized],
    )
  }

  private isExpired(row: Row): boolean {
    return Number(row.expires_at) <= this.now()
  }

  private now(): number {
    return (this.options.clock ?? Date.now)()
  }
}

function generateUserCode(): string {
  let code = ''
  for (let index = 0; index < 8; index += 1) code += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)]
  return code
}

export function normalizeUserCode(value: string): string {
  return value.toUpperCase().replace(/[^A-Z]/g, '')
}

function formatUserCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function clip(value: string | undefined, length: number): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed.slice(0, length) : null
}
