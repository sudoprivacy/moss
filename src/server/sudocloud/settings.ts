import type { DbDriver } from '../db/driver.js'
import type { IdentityActor } from '../identity/organizationIdentityService.js'

export const SETTINGS_DDL = `
CREATE TABLE IF NOT EXISTS sudocloud_settings (
  setting_key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at BIGINT NOT NULL
)`

export type RechargeMode = 'pay' | 'approve' | 'disabled'
export type LoginMethod = 'sms' | 'password' | 'cas'

export interface SudocloudSettings {
  recharge_mode: RechargeMode
  credit_application: { min_points: number; max_points: number; allow_duplicate_pending: boolean }
  scode_auto_model: string
}

export class SudocloudSettingsError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message)
    this.name = 'SudocloudSettingsError'
  }
}

/**
 * Operator-editable settings of the SudoCloud service. Registration is always
 * phone + invitation code; customers sign in with SMS codes and operators (the
 * platform organization) with a password.
 */
export class SudocloudSettingsService {
  constructor(private readonly options: {
    driver: DbDriver
    defaults: SudocloudSettings
    paymentsAvailable: boolean
    routerRootUrl: string
    deviceVerificationUri: string
    platformOrganizationId: () => Promise<string | null>
  }) {}

  async initialize(): Promise<void> {
    await this.options.driver.exec(SETTINGS_DDL)
  }

  async getLoginMethod(orgId?: string): Promise<LoginMethod> {
    if (orgId && orgId === await this.options.platformOrganizationId()) return 'password'
    return 'sms'
  }

  async get(): Promise<SudocloudSettings> {
    const rows = await this.options.driver.all<{ setting_key: string; value_json: string }>(
      'SELECT setting_key, value_json FROM sudocloud_settings',
    )
    const stored = Object.fromEntries(rows.map(row => [row.setting_key, JSON.parse(row.value_json) as unknown]))
    const defaults = this.options.defaults
    const credit = { ...defaults.credit_application, ...(stored.credit_application as object | undefined) }
    const mode = (stored.recharge_mode as RechargeMode | undefined) ?? defaults.recharge_mode
    return {
      recharge_mode: mode === 'pay' && !this.options.paymentsAvailable ? 'disabled' : mode,
      credit_application: credit,
      scode_auto_model: typeof stored.scode_auto_model === 'string' ? stored.scode_auto_model : defaults.scode_auto_model,
    }
  }

  /** `GET /api/v1/system-config`: what clients (portal, bootstrap) need before signing in. */
  async getPublicConfig(): Promise<Record<string, unknown>> {
    const settings = await this.get()
    return {
      login_method: 0,
      auth_methods: ['phone'],
      registration: { phone_enabled: true, invitation_required: true, auto_create_org: false },
      recharge_mode: settings.recharge_mode,
      credit_application: {
        enabled: settings.recharge_mode === 'approve' ? 1 : 0,
        min_points: settings.credit_application.min_points,
        max_points: settings.credit_application.max_points,
      },
      sudorouter_baseurl: this.options.routerRootUrl,
      scode_auto_model: settings.scode_auto_model,
      device_authorization: { enabled: 1, verification_uri: this.options.deviceVerificationUri },
    }
  }

  async getCreditApplicationPolicy(): Promise<{
    rechargeMode: 'payment' | 'approve' | 'disabled'
    minPoints: number
    maxPoints: number
    allowDuplicatePending: boolean
  }> {
    const settings = await this.get()
    return {
      rechargeMode: settings.recharge_mode === 'pay' ? 'payment' : settings.recharge_mode,
      minPoints: settings.credit_application.min_points,
      maxPoints: settings.credit_application.max_points,
      allowDuplicatePending: settings.credit_application.allow_duplicate_pending,
    }
  }

  async getAdminConfig(actor: IdentityActor): Promise<Record<string, unknown>> {
    this.assertOperator(actor)
    return { ...(await this.get()), payments_available: this.options.paymentsAvailable }
  }

  async update(actor: IdentityActor, body: Record<string, unknown>): Promise<void> {
    this.assertOperator(actor)
    const patch: Partial<SudocloudSettings> = {}
    if (body.recharge_mode !== undefined) {
      if (!['pay', 'approve', 'disabled'].includes(String(body.recharge_mode))) {
        throw new SudocloudSettingsError(400, '充值方式无效')
      }
      if (body.recharge_mode === 'pay' && !this.options.paymentsAvailable) {
        throw new SudocloudSettingsError(400, '在线支付未配置，不能启用')
      }
      patch.recharge_mode = body.recharge_mode as RechargeMode
    }
    if (body.credit_application !== undefined) {
      const value = body.credit_application as Record<string, unknown> | null
      const min = Number(value?.min_points)
      const max = Number(value?.max_points)
      if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min || max > 100_000_000) {
        throw new SudocloudSettingsError(400, '额度申请范围无效')
      }
      patch.credit_application = { min_points: min, max_points: max, allow_duplicate_pending: value?.allow_duplicate_pending === true }
    }
    if (body.scode_auto_model !== undefined) {
      const model = String(body.scode_auto_model).trim()
      if (model.length > 100 || /\s/.test(model)) throw new SudocloudSettingsError(400, '默认模型名称无效')
      patch.scode_auto_model = model
    }
    if (Object.keys(patch).length === 0) throw new SudocloudSettingsError(400, '没有可更新的配置')
    const now = Date.now()
    await this.options.driver.transaction(async () => {
      for (const [key, value] of Object.entries(patch)) {
        await this.options.driver.run(`
          INSERT INTO sudocloud_settings (setting_key, value_json, updated_by, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (setting_key) DO UPDATE SET value_json = excluded.value_json,
            updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        [key, JSON.stringify(value), actor.userId, now])
      }
    })
  }

  private assertOperator(actor: IdentityActor): void {
    if (actor.role !== 'super_admin' || actor.organizationScoped) throw new SudocloudSettingsError(403, '仅运营管理员可以修改系统配置')
  }
}
