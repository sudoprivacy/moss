import { randomUUID } from 'node:crypto'
import type { BillingRepository } from '../billing/billingRepository.js'
import type { SudorouterAccountService, SudorouterSecretPort } from '../billing/sudorouterAccountService.js'
import type { SudorouterAccountPort, SudorouterKeyPort } from '../billing/sudorouterAdapter.js'
import type { IdentityActor } from '../identity/organizationIdentityService.js'

/** new-api quota units per US dollar. */
export const QUOTA_PER_USD = 500_000
const TOKEN_NAMESPACE = 'moss:sudorouter-users'
const NON_CHAT_MODEL = /embedding|rerank|whisper|tts|dall-e|image|moderation/i

export class SudocloudAccountError extends Error {
  constructor(readonly statusCode: number, message: string, readonly code = 'account_error') {
    super(message)
    this.name = 'SudocloudAccountError'
  }
}

export interface AccountSummary {
  status: 'ready' | 'credential_pending'
  balance_usd: number
  used_usd: number
  /** Raw SudoRouter quota units (500,000 per US dollar). */
  balance_quota: number
  used_quota: number
  key_masked: string | null
  router_url: string
}

export type ClientRuntime =
  | { localRuntime: { userId: string; organizationId: string; status: 'credential_pending' | 'models_unavailable' }; models: string[] }
  | {
    localRuntime: { userId: string; organizationId: string; status: 'ready'; protocol: 'openai-completions' }
    sudorouter_key: string
    model_service_url: string
    models: string[]
    scode_auto_model: string
    balance_usd: number
  }

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/**
 * The customer-facing account: balance and usage come from SudoRouter, which is
 * the only ledger of what a customer can still spend. SudoCloud keeps the key
 * (in the vault) and records what it changed.
 */
export class SudocloudAccountService {
  private readonly fetchImpl: FetchLike

  constructor(private readonly options: {
    billing: BillingRepository
    accounts: Pick<SudorouterAccountService, 'getAccount' | 'ensureAccount'>
    router: Pick<SudorouterAccountPort, 'getUser' | 'createToken'> & SudorouterKeyPort
    secrets: SudorouterSecretPort
    /** Base URL clients use for model calls, e.g. https://api.sudorouter.ai/v1 */
    modelServiceUrl: string
    /** Where this server lists models with a customer's key; defaults to modelServiceUrl. */
    discoveryUrl?: string
    /** Preferred default model for the SudoCode deployment assistant. */
    preferredModels: () => Promise<string[]> | string[]
    ensureAccountFor: (actor: IdentityActor) => Promise<void>
    fetch?: FetchLike
    clock?: () => number
  }) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init))
  }

  async summary(actor: IdentityActor): Promise<AccountSummary> {
    const account = await this.options.accounts.getAccount(actor.userId, actor.orgId).catch(() => null)
    const routerUrl = this.options.modelServiceUrl
    if (!account) return { status: 'credential_pending', balance_usd: 0, used_usd: 0, balance_quota: 0, used_quota: 0, key_masked: null, router_url: routerUrl }
    const live = await this.options.router.getUser(account.externalUserId)
    if (!live) throw new SudocloudAccountError(502, '无法读取 SudoRouter 账户余额', 'router_unavailable')
    await this.options.billing.upsertExternalAccount({
      provider: 'sudorouter', ownerType: 'user', ownerId: actor.userId,
      externalAccountId: live.externalUserId, quotaUnits: live.quotaUnits, usedQuotaUnits: live.usedQuotaUnits,
      tokenSecretRef: account.tokenSecretRef, updatedAt: this.now(),
    })
    return {
      status: 'ready',
      balance_usd: toUsd(live.quotaUnits),
      used_usd: toUsd(live.usedQuotaUnits),
      balance_quota: live.quotaUnits,
      used_quota: live.usedQuotaUnits,
      key_masked: maskKey(account.token),
      router_url: routerUrl,
    }
  }

  /** The key itself, for the account owner only (portal "copy key"). */
  async revealKey(actor: IdentityActor): Promise<string> {
    const account = await this.requireAccount(actor)
    return normalizeKey(account.token)
  }

  /**
   * Issue a new key, store it, then disable every other key of this router user.
   * The new key is live before the old ones stop, so a failure part-way never
   * leaves the customer without a working key.
   */
  async resetKey(actor: IdentityActor): Promise<{ key: string; disabled: number }> {
    const account = await this.requireAccount(actor)
    const previous = await this.options.router.listTokens(account.externalUserId)
    const stamp = new Date(this.now()).toISOString().slice(0, 19).replace(/[-:T]/g, '')
    const token = await this.options.router.createToken({
      externalUserId: account.externalUserId,
      name: `sudocloud-${stamp}`,
      idempotencyKey: `sudocloud:key-reset:${actor.userId}:${randomUUID()}`,
    })
    await this.options.secrets.putSecret(TOKEN_NAMESPACE, actor.userId, token, `org:${actor.orgId}`)
    let disabled = 0
    for (const item of previous) {
      if (!item.enabled) continue
      await this.options.router.setTokenEnabled(item.id, false, 'SudoCloud key reset')
      disabled += 1
    }
    await this.options.billing.insertAuditEvent({
      id: randomUUID(), action: 'SUDOROUTER_KEY_RESET', aggregateType: 'sudorouter_account',
      aggregateId: account.externalUserId, actorUserId: actor.userId, orgId: actor.orgId,
      contextSource: 'online', idempotencyKey: `sudocloud:key-reset:${randomUUID()}`,
      payload: { disabledTokens: disabled }, createdAt: this.now(),
    })
    return { key: normalizeKey(token), disabled }
  }

  /** Keep the router account's status in step with the SudoCloud account. */
  async setRouterEnabled(userId: string, orgId: string, enabled: boolean): Promise<void> {
    const account = await this.options.accounts.getAccount(userId, orgId).catch(() => null)
    if (!account) return
    await this.options.router.setUserEnabled(account.externalUserId, enabled)
  }

  /** What SudoCode and other local clients need to call models as this customer. */
  async clientRuntime(actor: IdentityActor): Promise<ClientRuntime> {
    const identity = { userId: actor.userId, organizationId: actor.orgId }
    let account = await this.options.accounts.getAccount(actor.userId, actor.orgId).catch(() => null)
    if (!account) {
      try {
        await this.options.ensureAccountFor(actor)
        account = await this.options.accounts.getAccount(actor.userId, actor.orgId)
      } catch {
        account = null
      }
    }
    if (!account) return { localRuntime: { ...identity, status: 'credential_pending' }, models: [] }
    const key = normalizeKey(account.token)
    const models = await this.listModels(key).catch((): string[] => [])
    if (models.length === 0) return { localRuntime: { ...identity, status: 'models_unavailable' }, models: [] }
    const preferred = (await this.options.preferredModels()).find(model => models.includes(model))
    const live = await this.options.router.getUser(account.externalUserId).catch(() => null)
    return {
      localRuntime: { ...identity, status: 'ready', protocol: 'openai-completions' },
      sudorouter_key: key,
      model_service_url: this.options.modelServiceUrl,
      models,
      scode_auto_model: preferred ?? models[0]!,
      balance_usd: live ? toUsd(live.quotaUnits) : 0,
    }
  }

  private async listModels(key: string): Promise<string[]> {
    const response = await this.fetchImpl(`${(this.options.discoveryUrl ?? this.options.modelServiceUrl).replace(/\/+$/, '')}/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return []
    const payload = await response.json() as { data?: Array<{ id?: unknown }> }
    return (payload.data ?? [])
      .map(item => typeof item.id === 'string' ? item.id : '')
      .filter(id => id && !NON_CHAT_MODEL.test(id))
      .sort()
  }

  private async requireAccount(actor: IdentityActor) {
    const account = await this.options.accounts.getAccount(actor.userId, actor.orgId).catch(() => null)
    if (!account) throw new SudocloudAccountError(409, 'SudoRouter 账户尚未开通，请稍后重试', 'credential_pending')
    return account
  }

  private now(): number {
    return (this.options.clock ?? Date.now)()
  }
}

export function toUsd(quotaUnits: number): number {
  return Math.round((quotaUnits / QUOTA_PER_USD) * 1_000_000) / 1_000_000
}

export function normalizeKey(token: string): string {
  const value = token.trim()
  return value.startsWith('sk-') ? value : `sk-${value}`
}

export function maskKey(token: string): string {
  const key = normalizeKey(token)
  return key.length <= 10 ? 'sk-****' : `${key.slice(0, 5)}****${key.slice(-4)}`
}
