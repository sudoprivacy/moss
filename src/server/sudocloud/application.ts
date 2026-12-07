import type { Context, Hono } from 'hono'
import { createSudoworkCompatibilityApp } from '../api/compat/sudowork/app.js'
import type { LegacyRateLimitStore } from '../api/compat/sudowork/legacyRateLimit.js'
import { onlineCommandContext } from '../application/commandContext.js'
import type { AuthCenterDb } from '../authCenter/db.js'
import type { BillingPaymentPort } from '../api/compat/sudowork/billingService.js'
import type { FuiouRefundPort } from '../billing/refundService.js'
import type {
  SudorouterAccountPort,
  SudorouterKeyPort,
  SudorouterUsagePort,
} from '../billing/sudorouterAdapter.js'
import type { LegacyKeyValueStore } from '../identity/legacyToken.js'
import { SmsVerificationService, type SmsCodeStore, type SmsSender } from '../identity/smsVerification.js'
import { SudocloudAccountService } from './accountService.js'
import type { SudocloudConfig } from './config.js'
import { SudocloudCore } from './core.js'
import { DeviceAuthorizationService } from './deviceAuthorization.js'
import { registerSudocloudRoutes } from './routes.js'
import { SecretVault } from './secretVault.js'
import { SudocloudSettingsService } from './settings.js'

/** Redis in production; an in-memory map in tests. */
export type SudocloudKeyValueStore = LegacyKeyValueStore & SmsCodeStore & LegacyRateLimitStore

export type SudocloudRouterPort = SudorouterAccountPort & SudorouterKeyPort & SudorouterUsagePort

export interface SudocloudApplication {
  app: Hono
  core: SudocloudCore
  settings: SudocloudSettingsService
  accounts: SudocloudAccountService
  devices: DeviceAuthorizationService
}

/**
 * Assemble the SudoCloud HTTP application from its stores and adapters. The
 * process wiring (listening, Redis, file paths) lives in server.ts so tests
 * can build the same application in memory.
 */
export async function createSudocloudApplication(input: {
  config: Pick<SudocloudConfig, 'server' | 'sudorouter' | 'recharge' | 'sms' | 'operator' | 'operatorPassword' | 'legacyJwtSecret' | 'secretKey'>
  auth: AuthCenterDb
  kv: SudocloudKeyValueStore
  router: SudocloudRouterPort
  smsSender: SmsSender
  payment?: BillingPaymentPort & FuiouRefundPort
  /** Used to list models with a customer's key. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
  clientAddress?: (context: Context) => string
}): Promise<SudocloudApplication> {
  const { config, auth } = input
  const core = await SudocloudCore.open(auth, { username: 'admin' })
  await core.ensureOperator(config.operator.phone ? {
    phone: config.operator.phone, password: config.operatorPassword, name: config.operator.name,
  } : undefined)

  const driver = auth.driver
  const vault = new SecretVault(driver, config.secretKey)
  await vault.initialize()
  const devices = new DeviceAuthorizationService({ driver, verificationUri: `${config.server.publicBaseUrl}/device` })
  await devices.initialize()
  const accounts = core.createSudorouterAccounts(input.router, vault)

  const platformOrganizationId = async () => (
    await driver.get<{ id: string }>('SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1')
  )?.id ?? null
  const paymentsAvailable = Boolean(input.payment) && config.recharge.enabled
  const settings = new SudocloudSettingsService({
    driver,
    defaults: {
      recharge_mode: paymentsAvailable ? 'pay' : 'disabled',
      credit_application: { min_points: 100, max_points: 1_000_000, allow_duplicate_pending: false },
      scode_auto_model: '',
    },
    paymentsAvailable,
    routerRootUrl: config.sudorouter.modelServiceUrl.replace(/\/v1$/, ''),
    deviceVerificationUri: `${config.server.publicBaseUrl}/device`,
    platformOrganizationId,
  })
  await settings.initialize()

  const sms = new SmsVerificationService({
    store: input.kv,
    sender: input.smsSender,
    codeLength: config.sms.codeLength,
    expireMinutes: config.sms.expireMinutes,
    sendIntervalSeconds: config.sms.sendIntervalSeconds,
    maxPerDay: config.sms.maxPerDay,
  })

  const identity = core.createIdentityService({
    tokenStore: input.kv,
    legacyJwtSecret: config.legacyJwtSecret,
    accountProvisioner: accounts,
    getLoginMethod: orgId => settings.getLoginMethod(orgId),
  })

  const accountService = new SudocloudAccountService({
    billing: core.billingRepository,
    accounts,
    router: input.router,
    secrets: vault,
    modelServiceUrl: config.sudorouter.modelServiceUrl,
    // Server-side calls use the management address, which may be internal.
    discoveryUrl: `${config.sudorouter.baseUrl}/v1`,
    preferredModels: async () => {
      const configured = (await settings.get()).scode_auto_model.trim()
      return configured ? [configured, ...config.sudorouter.preferredModels] : config.sudorouter.preferredModels
    },
    ensureAccountFor: async actor => {
      const user = await auth.getUserById(actor.userId)
      if (!user) return
      await accounts.ensureAccount({
        ownerId: user.id, orgId: user.orgId, username: user.name,
        displayName: user.displayName ?? user.name, initialQuotaUnits: 0,
      }, onlineCommandContext(`sudocloud:runtime:${user.id}`))
    },
    fetch: input.fetch,
  })

  const administration = core.createAdministrationService({
    accountProvisioner: accounts,
    defaultInitialQuota: 0,
    onRouterAccessChange: (userId, orgId, enabled) => accountService.setRouterEnabled(userId, orgId, enabled),
  })
  const billing = core.createBillingService({
    sudorouter: input.router,
    payment: input.payment,
    paymentsEnabled: paymentsAvailable,
    getCreditPolicy: () => settings.getCreditApplicationPolicy(),
    testPaymentAmountCents: paymentsAvailable && config.recharge.fuiou.testMode ? 1 : undefined,
  })
  const usage = core.createUsageService({ listModels: async () => [], sudorouter: input.router })

  const app = createSudoworkCompatibilityApp({
    identity,
    administration,
    legacyAdministration: administration,
    systemConfiguration: settings,
    billing: billing.service,
    legacyUsage: usage,
    rateLimit: input.kv,
    sms,
  })
  registerSudocloudRoutes(app, {
    getActor: token => identity.getActor(token),
    startDeviceSession: request => identity.startSessionForApprovedDevice(request),
    accounts: accountService,
    devices,
    clientAddress: input.clientAddress ?? (() => 'unknown'),
  })
  return { app, core, settings, accounts: accountService, devices }
}
