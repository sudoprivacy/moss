import { randomUUID } from 'node:crypto'
import { onlineCommandContext } from '../application/commandContext.js'
import { hashPassword, type AuthCenterDb, type AuthCenterOrganization, type AuthCenterUser, type BootstrapAdminConfig } from '../authCenter/db.js'
import { IdentityRepository } from '../identity/identityRepository.js'
import { UnifiedIdentityService } from '../identity/unifiedIdentityService.js'
import { OrganizationIdentityService } from '../identity/organizationIdentityService.js'
import { AccountMemberships } from '../identity/accountMemberships.js'
import { ClientPolicyRepository } from '../configuration/clientPolicyRepository.js'
import type { LegacyKeyValueStore } from '../identity/legacyToken.js'
import { BillingRepository } from '../billing/billingRepository.js'
import { WalletService } from '../billing/walletService.js'
import { BillingCoordinator } from '../billing/billingCoordinator.js'
import { RechargeService } from '../billing/rechargeService.js'
import { CreditApplicationService, type CreditApplicationPolicy } from '../billing/creditApplicationService.js'
import { RefundService, type FuiouRefundPort } from '../billing/refundService.js'
import { SudorouterAccountService, type SudorouterSecretPort } from '../billing/sudorouterAccountService.js'
import type { SudorouterAccountPort, SudorouterPort, SudorouterUsagePort } from '../billing/sudorouterAdapter.js'
import { SudoworkIdentityService } from '../api/compat/sudowork/identityService.js'
import { SudoworkAdministrationService } from '../api/compat/sudowork/adminService.js'
import { SudoworkBillingService, type BillingPaymentPort } from '../api/compat/sudowork/billingService.js'
import { SudoworkLegacyUsageService } from '../api/compat/sudowork/legacyUsageService.js'

const BOOTSTRAP_LOCK_KEY = 'moss:auth-bootstrap'
const BOOTSTRAP_LOCK_TIMEOUT_MS = 5_000

export interface SudocloudBootstrapOperator {
  phone: string
  password: string
  name?: string
}

/**
 * Composition root for SudoCloud. It owns the identity and billing services the
 * product keeps and nothing else: no sessions, agents, catalogs or organization
 * shared billing. Accounts are personal — every customer has their own
 * SudoRouter account and key.
 */
export class SudocloudCore {
  readonly identities: IdentityRepository
  readonly unifiedIdentity: UnifiedIdentityService
  readonly organizations: OrganizationIdentityService
  readonly accounts: AccountMemberships
  readonly clientPolicies: ClientPolicyRepository
  readonly billingRepository: BillingRepository
  readonly wallet: WalletService

  private constructor(readonly db: AuthCenterDb) {
    this.identities = new IdentityRepository(db.driver)
    this.accounts = new AccountMemberships(db.driver)
    this.clientPolicies = new ClientPolicyRepository(db.driver)
    this.unifiedIdentity = new UnifiedIdentityService(db, this.identities)
    this.organizations = new OrganizationIdentityService(db, this.identities, this.unifiedIdentity, this.clientPolicies)
    this.billingRepository = new BillingRepository(db.driver)
    this.wallet = new WalletService(db.driver, this.billingRepository)
  }

  static async open(db: AuthCenterDb, bootstrapAdmin: BootstrapAdminConfig): Promise<SudocloudCore> {
    const deadline = Date.now() + BOOTSTRAP_LOCK_TIMEOUT_MS
    while (true) {
      const done = await db.driver.tryRunExclusive(BOOTSTRAP_LOCK_KEY, async () => (
        await db.isInitialized() ? db.ensureBootstrapAdmin(bootstrapAdmin) : db.bootstrap(bootstrapAdmin)
      ))
      if (done) break
      if (Date.now() >= deadline) throw new Error('Timed out waiting for the authentication bootstrap lock')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    await db.loadSecretCache()
    const core = new SudocloudCore(db)
    await core.ensureCompatibilityRecords()
    return core
  }

  /** Every organization and user needs a numeric alias and a wallet for the legacy API surface. */
  async ensureCompatibilityRecords(): Promise<void> {
    await this.db.driver.transaction(async () => {
      const organizations = await this.db.driver.all<AuthCenterOrganization & Record<string, unknown>>(
        'SELECT id, name, ext_org_id AS "extOrgId", created_at AS "createdAt" FROM organizations ORDER BY created_at ASC',
      )
      for (const organization of organizations) {
        if (!(await this.identities.getOrganizationProfile(organization.id))) {
          await this.identities.putOrganizationProfile({
            orgId: organization.id,
            code: `moss-${organization.id}`,
            loginMethod: 'password',
            localEnabled: true,
            cloudEnabled: true,
          })
        }
        if (await this.identities.getNumericAlias('enterprise', organization.id) === null) {
          await this.identities.allocateNumericAlias('enterprise', organization.id, organization.id)
        }
        await this.identities.ensureWallet('organization', organization.id)
      }
      const users = await this.db.driver.all<AuthCenterUser & Record<string, unknown>>(
        `SELECT id, org_id AS "orgId", email, name, display_name AS "displayName", department_id AS "departmentId",
                role, status, local_auth AS "localAuth", token_limit AS "tokenLimit", password_hash AS "passwordHash",
                password_updated_at AS "passwordUpdatedAt", last_login_at AS "lastLoginAt", created_at AS "createdAt",
                ext_user_id AS "extUserId", phone
         FROM users ORDER BY created_at ASC`,
      )
      for (const user of users) {
        await this.accounts.ensureExisting(user)
        if (await this.identities.getNumericAlias('user', user.id) === null) {
          await this.identities.allocateNumericAlias('user', user.id, user.orgId)
        }
        await this.identities.ensureWallet('user', user.id)
      }
    })
  }

  /**
   * The operator console signs in with phone + password. Ensure the configured
   * operator exists as a super admin of the first (platform) organization.
   */
  async ensureOperator(operator: SudocloudBootstrapOperator | undefined): Promise<void> {
    if (!operator?.phone.trim() || !operator.password) return
    const phone = operator.phone.trim()
    const existing = await this.identities.findAuthIdentity('phone', 'sudowork', phone)
    if (existing) return
    const platform = (await this.db.driver.all<{ id: string }>('SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1'))[0]
    if (!platform) throw new Error('No platform organization exists for the operator account')
    await this.unifiedIdentity.createUser({
      orgId: platform.id,
      username: phone,
      phone,
      password: operator.password,
      displayName: operator.name?.trim() || '运营管理员',
      role: 'super_admin',
      status: 'active',
    }, onlineCommandContext(`sudocloud:operator:${phone}`))
    const created = await this.identities.findAuthIdentity('phone', 'sudowork', phone)
    if (created) await this.db.updateUserPassword(created.userId, hashPassword(operator.password), Date.now())
  }

  createSudorouterAccounts(provider: SudorouterAccountPort, secrets: SudorouterSecretPort): SudorouterAccountService {
    return new SudorouterAccountService(this.db.driver, this.billingRepository, provider, secrets)
  }

  createIdentityService(input: {
    tokenStore: LegacyKeyValueStore
    legacyJwtSecret: string
    accountProvisioner?: Pick<SudorouterAccountService, 'ensureAccount'>
    getLoginMethod: (orgId: string) => 'sms' | 'password' | 'cas' | Promise<'sms' | 'password' | 'cas'>
  }): SudoworkIdentityService {
    return new SudoworkIdentityService({
      unifiedIdentity: this.unifiedIdentity,
      authDb: this.db,
      identities: this.identities,
      tokenStore: input.tokenStore,
      legacyJwtSecret: input.legacyJwtSecret,
      accountProvisioner: input.accountProvisioner,
      getLoginMethod: input.getLoginMethod,
    })
  }

  createAdministrationService(input: {
    accountProvisioner?: Pick<SudorouterAccountService, 'ensureAccount'>
    defaultInitialQuota: number
    onRouterAccessChange?: (userId: string, orgId: string, enabled: boolean) => Promise<void>
  }): SudoworkAdministrationService {
    return new SudoworkAdministrationService(this.organizations, this.identities, this.db, input)
  }

  createBillingService(input: {
    sudorouter: SudorouterPort
    payment?: BillingPaymentPort & FuiouRefundPort
    paymentsEnabled: boolean
    getCreditPolicy(orgId: string): Promise<CreditApplicationPolicy> | CreditApplicationPolicy
    testPaymentAmountCents?: number
  }): { service: SudoworkBillingService; coordinator: BillingCoordinator } {
    const repository = this.billingRepository
    const coordinator = new BillingCoordinator(this.db.driver, repository, this.wallet, input.sudorouter)
    const recharge = new RechargeService(this.db.driver, repository, {
      numericAliasAllocator: (orderId, orgId) => this.identities.allocateNumericAlias('billing_order', orderId, orgId),
      testPaymentAmountCents: input.testPaymentAmountCents,
    })
    const credit = new CreditApplicationService(
      this.db.driver, repository, this.identities, coordinator, { getPolicy: input.getCreditPolicy },
    )
    const refund = input.payment
      ? new RefundService(this.db.driver, repository, this.identities, this.wallet, coordinator, input.payment)
      : undefined
    const service = new SudoworkBillingService({
      db: this.db.driver, auth: this.db, identities: this.identities,
      isShared: async () => false,
      repository, wallet: this.wallet, recharge, coordinator, credit, refund,
      payment: input.payment, paymentsEnabled: input.paymentsEnabled,
    })
    return { service, coordinator }
  }

  createUsageService(input: {
    listModels: (orgId?: string) => Promise<Array<{ id: string; name?: string }>>
    sudorouter?: SudorouterPort & SudorouterUsagePort
  }): SudoworkLegacyUsageService {
    return new SudoworkLegacyUsageService({
      db: this.db.driver,
      auth: this.db,
      identities: this.identities,
      repository: this.billingRepository,
      wallet: this.wallet,
      listModels: input.listModels,
      isShared: async () => false,
      sudorouter: input.sudorouter,
    })
  }

  newId(): string {
    return randomUUID()
  }
}
