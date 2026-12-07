import { randomUUID } from 'node:crypto'
import {
  AuthCenterDb,
  hashPassword,
  isLegacyPasswordHash,
  verifyPassword,
  type AuthCenterUser,
} from '../../../authCenter/db.js'
import { IdentityRepository } from '../../../identity/identityRepository.js'
import {
  LegacyRefreshTokenService,
  issueLegacyJwt,
  resolveLegacyPrincipal,
  verifyLegacyJwt,
  type LegacyKeyValueStore,
} from '../../../identity/legacyToken.js'
import { onlineCommandContext } from '../../../application/commandContext.js'
import { UnifiedIdentityService } from '../../../identity/unifiedIdentityService.js'
import type { IdentityActor } from '../../../identity/organizationIdentityService.js'
import type { SudorouterAccountService } from '../../../billing/sudorouterAccountService.js'
import { pointsToQuota } from '../../../billing/sudorouterAdapter.js'

const ACCESS_TOKEN_TTL_SECONDS = 2 * 60 * 60
const LEGACY_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60

type LoginMethod = 'sms' | 'password' | 'cas'

export class SudoworkIdentityError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message)
    this.name = 'SudoworkIdentityError'
  }
}

export interface SudoworkLegacyUser {
  id: number
  phone: string
  nickname: string | null
  role: 'SUPER_ADMIN' | 'ENTERPRISE_ADMIN' | 'USER'
  status: 0 | 1 | 2
  enterpriseId: number
  enterpriseCode: string
}

export interface SudoworkLegacySession {
  accessToken: string
  legacyToken: string
  refreshToken: string
  expiresIn: number
  user: SudoworkLegacyUser
}

interface ServiceOptions {
  unifiedIdentity?: UnifiedIdentityService
  authDb: AuthCenterDb
  identities: IdentityRepository
  tokenStore: LegacyKeyValueStore
  legacyJwtSecret: string
  getLoginMethod?: (orgId: string) => LoginMethod | Promise<LoginMethod>
  nativeActorResolver?: (token: string) => Promise<IdentityActor | null>
  refreshTokenFactory?: () => string
  registrationTokenFactory?: () => string
  accountProvisioner?: Pick<SudorouterAccountService, 'ensureAccount'>
}

function toLegacyRole(role: string): SudoworkLegacyUser['role'] {
  if (role === 'super_admin') return 'SUPER_ADMIN'
  if (role === 'admin') return 'ENTERPRISE_ADMIN'
  return 'USER'
}

function toLegacyStatus(status: AuthCenterUser['status']): SudoworkLegacyUser['status'] {
  if (status === 'pending') return 0
  if (status === 'active') return 1
  return 2
}

export class SudoworkIdentityService {
  private readonly refreshTokens: LegacyRefreshTokenService
  private readonly tokenFactory: () => string
  private readonly registrationTokenFactory: () => string
  private readonly unifiedIdentity: UnifiedIdentityService

  constructor(private readonly options: ServiceOptions) {
    if (!options.legacyJwtSecret.trim()) {
      throw new Error('Legacy JWT secret must be configured explicitly')
    }
    this.tokenFactory = options.refreshTokenFactory ?? randomUUID
    this.registrationTokenFactory = options.registrationTokenFactory
      ?? (() => randomUUID().replaceAll('-', ''))
    this.refreshTokens = new LegacyRefreshTokenService(
      options.tokenStore,
      this.tokenFactory,
      REFRESH_TOKEN_TTL_SECONDS,
    )
    this.unifiedIdentity = options.unifiedIdentity ?? new UnifiedIdentityService(
      options.authDb,
      options.identities,
    )
  }

  async loginByVerifiedPhone(input: {
    phone: string
    deviceId?: string
  }): Promise<
    | { needRegistration: true; registerToken: string; phone: string }
    | { needRegistration: false; session: SudoworkLegacySession }
  > {
    const phone = input.phone.trim()
    const identity = await this.options.identities.findAuthIdentity('phone', 'sudowork', phone)
    if (!identity) {
      const registerToken = this.registrationTokenFactory()
      await this.options.tokenStore.setex(
        `register_token:${registerToken}`,
        600,
        JSON.stringify({ phone, verified: true, created_at: Date.now() }),
      )
      return { needRegistration: true, registerToken, phone }
    }
    const user = await this.options.authDb.getUserByIdAndOrg(identity.userId, identity.orgId)
    if (!user) throw new SudoworkIdentityError(500, '用户企业信息异常')
    if (user.status !== 'active') {
      throw new SudoworkIdentityError(403, '该账户已被禁用，请联系管理员')
    }
    await this.assertLoginMethod(user.orgId, 'sms')
    return {
      needRegistration: false,
      session: await this.startSession(user, phone, 'sms', input.deviceId),
    }
  }

  async registerByVerifiedPhone(input: {
    registerToken: string
    nickname: string
    invitationCode: string
    deviceId?: string
    idempotencyKey?: string
  }): Promise<{ needRegistration: false; session: SudoworkLegacySession }> {
    const registerKey = `register_token:${input.registerToken}`
    const tokenData = await this.options.tokenStore.get(registerKey)
    if (!tokenData) {
      throw new SudoworkIdentityError(400, '注册凭证无效或已过期，请重新获取验证码')
    }
    let phone = ''
    try {
      const parsed = JSON.parse(tokenData) as Record<string, unknown>
      if (parsed.verified === true && typeof parsed.phone === 'string') phone = parsed.phone
    } catch {
      // Invalid handoff data is treated exactly like an expired token.
    }
    if (!phone) {
      throw new SudoworkIdentityError(400, '注册凭证无效或已过期，请重新获取验证码')
    }
    const existingIdentity = await this.options.identities.findAuthIdentity('phone', 'sudowork', phone)
    const existingUser = existingIdentity
      ? await this.options.authDb.getUserByIdAndOrg(existingIdentity.userId, existingIdentity.orgId)
      : null
    if (existingUser && (existingUser.status !== 'pending' || !this.options.accountProvisioner)) {
      await this.options.tokenStore.del(registerKey)
      throw new SudoworkIdentityError(400, '该手机号已注册，请直接登录')
    }
    const invitation = await this.options.identities.getInvitationByCode(input.invitationCode)
    if (!existingUser && !invitation) throw new SudoworkIdentityError(400, '邀请码不存在')
    if (!existingUser && invitation?.status !== 'pending') {
      throw new SudoworkIdentityError(400, '邀请码已被使用')
    }
    await this.assertLoginMethod(existingUser?.orgId ?? invitation!.orgId, 'sms')
    const createKey = input.idempotencyKey ?? `sudowork-register:${phone}:${input.invitationCode}`
    const created = existingUser ? { userId: existingUser.id } : await this.unifiedIdentity.createUser({
      orgId: invitation!.orgId,
      username: phone,
      phone,
      password: phone,
      displayName: input.nickname,
      role: 'user',
      status: this.options.accountProvisioner ? 'pending' : 'active',
      invitationCode: input.invitationCode,
    }, onlineCommandContext(createKey))
    await this.provisionAccount(created.userId, phone, input.nickname, createKey)
    await this.options.tokenStore.del(registerKey)
    const user = await this.options.authDb.getUserById(created.userId)
    if (!user) throw new SudoworkIdentityError(500, '用户企业信息异常')
    return {
      needRegistration: false,
      session: await this.startSession(user, phone, 'sms', input.deviceId),
    }
  }

  async registerByPassword(input: {
    phone: string
    password: string
    nickname: string
    invitationCode: string
    deviceId?: string
    idempotencyKey?: string
  }): Promise<SudoworkLegacySession> {
    const passwordError = validateLegacyPassword(input.password)
    if (passwordError) throw new SudoworkIdentityError(400, passwordError)
    const phone = input.phone.trim()
    const existingIdentity = await this.options.identities.findAuthIdentity('phone', 'sudowork', phone)
    const existingUser = existingIdentity
      ? await this.options.authDb.getUserByIdAndOrg(existingIdentity.userId, existingIdentity.orgId)
      : null
    if (existingUser && (existingUser.status !== 'pending' || !this.options.accountProvisioner)) {
      throw new SudoworkIdentityError(400, '用户名已存在')
    }
    const invitation = await this.options.identities.getInvitationByCode(input.invitationCode)
    if (!existingUser && !invitation) throw new SudoworkIdentityError(400, '邀请码不存在')
    if (!existingUser && invitation?.status !== 'pending') {
      throw new SudoworkIdentityError(400, '邀请码已被使用')
    }
    await this.assertLoginMethod(existingUser?.orgId ?? invitation!.orgId, 'password')
    const createKey = input.idempotencyKey ?? `sudowork-register:${phone}:${input.invitationCode}`
    try {
      const created = existingUser ? { userId: existingUser.id } : await this.unifiedIdentity.createUser({
        orgId: invitation!.orgId,
        username: phone,
        displayName: input.nickname,
        password: input.password,
        phone,
        role: 'user',
        status: this.options.accountProvisioner ? 'pending' : 'active',
        invitationCode: input.invitationCode,
      }, onlineCommandContext(createKey))
      await this.provisionAccount(created.userId, phone, input.nickname, createKey)
    } catch (error) {
      if (error instanceof Error && /Username already exists|UNIQUE constraint failed/.test(error.message)) {
        throw new SudoworkIdentityError(400, '用户名已存在')
      }
      throw error
    }
    return this.loginByPassword({
      phone,
      password: input.password,
      deviceId: input.deviceId,
    })
  }

  private async provisionAccount(
    userId: string,
    username: string,
    displayName: string,
    createKey: string,
  ): Promise<void> {
    if (!this.options.accountProvisioner) return
    const user = await this.options.authDb.getUserById(userId)
    const wallet = await this.options.identities.getWallet('user', userId)
    if (!user || !wallet) throw new SudoworkIdentityError(500, '用户初始化失败')
    try {
      await this.options.accountProvisioner.ensureAccount({
        ownerId: user.id,
        orgId: user.orgId,
        username,
        displayName: displayName.trim() || username,
        initialQuotaUnits: pointsToQuota(wallet.balanceUnits),
      }, onlineCommandContext(`sudorouter:${createKey}`))
      await this.options.authDb.updateUser(user.id, { status: 'active' })
    } catch {
      throw new SudoworkIdentityError(500, 'Sudorouter 用户初始化失败，请稍后重试')
    }
  }

  async loginByPassword(input: {
    phone: string
    password: string
    deviceId?: string
    nowSeconds?: number
  }): Promise<SudoworkLegacySession> {
    const phone = input.phone.trim()
    const identity = await this.options.identities.findAuthIdentity('phone', 'sudowork', phone)
    const user = identity ? await this.options.authDb.getUserByIdAndOrg(identity.userId, identity.orgId) : null
    if (!user || !verifyPassword(input.password, user.passwordHash)) {
      throw new SudoworkIdentityError(401, '账号或密码错误')
    }
    if (user.status !== 'active') {
      throw new SudoworkIdentityError(403, '该账户已被禁用，请联系管理员')
    }
    await this.assertLoginMethod(user.orgId, 'password')

    await this.options.authDb.driver.transaction(async () => {
      if (isLegacyPasswordHash(user.passwordHash)) {
        await this.options.authDb.updateUserPassword(user.id, hashPassword(input.password), Date.now())
      }
      await this.options.authDb.updateUserLastLogin(user.id)
    })

    return this.startSession(user, phone, 'password', input.deviceId, input.nowSeconds)
  }

  async loginAdminByPassword(input: {
    phone: string
    password: string
    deviceId?: string
    nowSeconds?: number
  }): Promise<SudoworkLegacySession> {
    const phone = input.phone.trim()
    const identity = await this.options.identities.findAuthIdentity('phone', 'sudowork', phone)
    const user = identity ? await this.options.authDb.getUserByIdAndOrg(identity.userId, identity.orgId) : null
    if (!user || (user.role !== 'admin' && user.role !== 'super_admin')) {
      throw new SudoworkIdentityError(404, '账号不存在')
    }
    if (!verifyPassword(input.password, user.passwordHash)) {
      throw new SudoworkIdentityError(401, '密码错误')
    }
    if (user.status !== 'active') {
      throw new SudoworkIdentityError(403, '该账户已被禁用，请联系管理员')
    }
    await this.assertLoginMethod(user.orgId, 'password')
    await this.options.authDb.driver.transaction(async () => {
      if (isLegacyPasswordHash(user.passwordHash)) {
        await this.options.authDb.updateUserPassword(user.id, hashPassword(input.password), Date.now())
      }
      await this.options.authDb.updateUserLastLogin(user.id)
    })
    return this.startSession(user, phone, 'password', input.deviceId, input.nowSeconds)
  }

  /** A device authorization the signed-in user approved in the browser (RFC 8628). */
  async startSessionForApprovedDevice(input: { userId: string; deviceId?: string }): Promise<SudoworkLegacySession> {
    const user = await this.options.authDb.getUserById(input.userId)
    if (!user) throw new SudoworkIdentityError(401, '登录凭证已失效，请重新登录')
    if (user.status !== 'active') throw new SudoworkIdentityError(403, '该账户已被禁用，请联系管理员')
    const phone = (await this.options.identities.findAuthIdentityByUser(user.id, 'phone', 'sudowork'))?.normalizedSubject
    if (!phone) throw new SudoworkIdentityError(403, '该账户未绑定手机号')
    await this.options.authDb.updateUserLastLogin(user.id)
    return this.startSession(user, phone, 'sms', input.deviceId)
  }

  async startSessionForCanonicalUser(input: {
    userId: string
    account: string
    deviceId?: string
    nowSeconds?: number
  }): Promise<SudoworkLegacySession> {
    const user = await this.options.authDb.getUserById(input.userId)
    if (!user) throw new SudoworkIdentityError(401, '登录凭证已失效，请重新登录')
    if (user.status !== 'active') throw new SudoworkIdentityError(403, 'CAS 用户已被禁用')
    await this.assertLoginMethod(user.orgId, 'cas')
    return this.startSession(user, input.account, 'cas', input.deviceId, input.nowSeconds)
  }

  async changePassword(input: {
    accessToken: string
    oldPassword: string
    newPassword: string
    oldPasswordError?: string
    nowSeconds?: number
  }): Promise<void> {
    const passwordError = validateLegacyPassword(input.newPassword)
    if (passwordError) throw new SudoworkIdentityError(400, passwordError)
    const principal = await resolveLegacyPrincipal(
      input.accessToken,
      this.options.legacyJwtSecret,
      this.options.identities,
      this.options.authDb,
      input.nowSeconds,
    )
    if (!principal) throw new SudoworkIdentityError(401, '未授权')
    const user = await this.options.authDb.getUserByIdAndOrg(principal.userId, principal.orgId)
    if (!user) throw new SudoworkIdentityError(404, '用户不存在')
    await this.assertLoginMethod(user.orgId, 'password')
    if (!user.localAuth || !verifyPassword(input.oldPassword, user.passwordHash)) {
      throw new SudoworkIdentityError(401, input.oldPasswordError ?? '原始密码错误')
    }
    await this.options.authDb.updateUserPassword(user.id, hashPassword(input.newPassword), Date.now())
  }

  async updateProfile(accessToken: string, nickname: string, nowSeconds?: number): Promise<SudoworkLegacyUser> {
    const principal = await resolveLegacyPrincipal(
      accessToken,
      this.options.legacyJwtSecret,
      this.options.identities,
      this.options.authDb,
      nowSeconds,
    )
    if (!principal) throw new SudoworkIdentityError(401, '未授权')
    const user = await this.options.authDb.getUserByIdAndOrg(principal.userId, principal.orgId)
    if (!user) throw new SudoworkIdentityError(404, '用户不存在')
    const displayName = nickname.trim()
    if (!displayName) throw new SudoworkIdentityError(400, '昵称不能为空')
    await this.options.authDb.updateUser(user.id, { displayName })
    const phone = (await this.options.identities
      .findAuthIdentityByUser(user.id, 'phone', 'sudowork'))?.normalizedSubject
    if (!phone) throw new SudoworkIdentityError(500, '用户企业信息异常')
    return this.resolveLegacyUser({ ...user, displayName }, phone)
  }

  private async startSession(
    user: AuthCenterUser,
    phone: string,
    loginMethod: LoginMethod,
    deviceId?: string,
    nowSeconds?: number,
  ): Promise<SudoworkLegacySession> {
    const legacyUser = await this.resolveLegacyUser(user, phone)
    const refreshToken = this.tokenFactory()
    await this.options.tokenStore.setex(
      `refresh_token:${legacyUser.id}:${deviceId || 'default'}:${refreshToken}`,
      REFRESH_TOKEN_TTL_SECONDS,
      JSON.stringify({
        phone: legacyUser.phone,
        role: legacyUser.role,
        enterprise_id: legacyUser.enterpriseId,
        login_method: loginMethod,
      }),
    )
    return this.issueSessionTokens(legacyUser, refreshToken, nowSeconds)
  }

  async refresh(input: {
    refreshToken: string
    deviceId?: string
    nowSeconds?: number
  }): Promise<Pick<SudoworkLegacySession, 'accessToken' | 'refreshToken' | 'expiresIn'>> {
    const rotated = await this.refreshTokens.rotate(input.refreshToken, input.deviceId || 'default')
    if (!rotated) {
      throw new SudoworkIdentityError(401, 'refresh_token 无效或已过期')
    }
    try {
      await this.assertRefreshTokenStillAllowed(rotated.userId, rotated.claims.enterprise_id, rotated.claims.login_method)
    } catch (error) {
      await this.options.tokenStore.del(`refresh_token:${rotated.userId}:${rotated.deviceId}:${rotated.token}`)
        .catch(() => undefined)
      throw error
    }
    return {
      accessToken: issueLegacyJwt({
        secret: this.options.legacyJwtSecret,
        userId: rotated.userId,
        phone: rotated.claims.phone,
        role: rotated.claims.role,
        enterpriseId: rotated.claims.enterprise_id,
        expiresInSec: ACCESS_TOKEN_TTL_SECONDS,
        nowSeconds: input.nowSeconds,
      }),
      refreshToken: rotated.token,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    }
  }

  private async assertRefreshTokenStillAllowed(
    legacyUserId: number,
    legacyEnterpriseId: number | null,
    loginMethod?: LoginMethod,
  ): Promise<void> {
    const userAlias = await this.options.identities.resolveNumericAliasGlobal('user', legacyUserId)
    if (!userAlias) throw new SudoworkIdentityError(401, 'refresh_token 无效或已过期')
    if (legacyEnterpriseId !== null) {
      const orgAlias = await this.options.identities.resolveNumericAliasGlobal('enterprise', legacyEnterpriseId)
      if (!orgAlias || orgAlias.resourceId !== userAlias.orgId) {
        throw new SudoworkIdentityError(401, 'refresh_token 无效或已过期')
      }
    }
    const user = await this.options.authDb.getUserByIdAndOrg(userAlias.resourceId, userAlias.orgId)
    if (!user || user.status !== 'active') {
      throw new SudoworkIdentityError(403, '该账户已被禁用，请联系管理员')
    }
    await this.assertRefreshLoginMethod(user.orgId, loginMethod)
  }

  async getProfile(accessToken: string, nowSeconds?: number): Promise<SudoworkLegacyUser | null> {
    const claims = verifyLegacyJwt(
      accessToken,
      this.options.legacyJwtSecret,
      nowSeconds ?? Math.floor(Date.now() / 1000),
    )
    if (!claims) return null
    const principal = await resolveLegacyPrincipal(
      accessToken,
      this.options.legacyJwtSecret,
      this.options.identities,
      this.options.authDb,
      nowSeconds,
    )
    if (!principal) return null
    const user = await this.options.authDb.getUserByIdAndOrg(principal.userId, principal.orgId)
    return user ? this.resolveLegacyUser(user, claims.phone) : null
  }

  async getActor(accessToken: string, nowSeconds?: number): Promise<IdentityActor | null> {
    const principal = await resolveLegacyPrincipal(
      accessToken,
      this.options.legacyJwtSecret,
      this.options.identities,
      this.options.authDb,
      nowSeconds,
    )
    if (!principal) return await this.options.nativeActorResolver?.(accessToken) ?? null
    const user = await this.options.authDb.getUserByIdAndOrg(principal.userId, principal.orgId)
    if (!user || user.status !== 'active') return null
    return { userId: user.id, orgId: user.orgId, role: user.role }
  }

  async logout(input: {
    refreshToken?: string
    deviceId?: string
    accessToken?: string
    all?: boolean
    nowSeconds?: number
  }): Promise<void> {
    if (input.all && input.accessToken) {
      const profile = await this.getProfile(input.accessToken, input.nowSeconds)
      if (profile) {
        const keys = await this.options.tokenStore.keys(`refresh_token:${profile.id}:*`)
        if (keys.length > 0) await this.options.tokenStore.del(...keys)
      }
      return
    }
    if (input.refreshToken) {
      const keys = await this.options.tokenStore.keys(
        `refresh_token:*:${input.deviceId || 'default'}:${input.refreshToken}`,
      )
      if (keys.length > 0) await this.options.tokenStore.del(...keys)
    }
  }

  private async resolveLegacyUser(user: AuthCenterUser, phone: string): Promise<SudoworkLegacyUser> {
    const profile = await this.options.identities.getOrganizationProfile(user.orgId)
    const userId = await this.options.identities.getNumericAlias('user', user.id)
    const enterpriseId = await this.options.identities.getNumericAlias('enterprise', user.orgId)
    if (!profile || userId === null || enterpriseId === null) {
      throw new SudoworkIdentityError(500, '用户企业信息异常')
    }
    return {
      id: userId,
      phone,
      nickname: user.displayName,
      role: toLegacyRole(user.role),
      status: toLegacyStatus(user.status),
      enterpriseId,
      enterpriseCode: profile.code,
    }
  }

  private issueSessionTokens(
    user: SudoworkLegacyUser,
    refreshToken: string,
    nowSeconds?: number,
  ): SudoworkLegacySession {
    const common = {
      secret: this.options.legacyJwtSecret,
      userId: user.id,
      phone: user.phone,
      role: user.role,
      enterpriseId: user.enterpriseId,
      nowSeconds,
    }
    return {
      accessToken: issueLegacyJwt({ ...common, expiresInSec: ACCESS_TOKEN_TTL_SECONDS }),
      legacyToken: issueLegacyJwt({ ...common, expiresInSec: LEGACY_TOKEN_TTL_SECONDS }),
      refreshToken,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      user,
    }
  }

  private async assertRefreshLoginMethod(orgId: string, originalMethod?: LoginMethod): Promise<void> {
    if (originalMethod) {
      await this.assertLoginMethod(orgId, originalMethod)
      return
    }
    const actual = await this.options.getLoginMethod?.(orgId)
    if (!actual || actual === 'password') return
    throw new SudoworkIdentityError(403, '当前企业未开启用户名密码登录')
  }

  private async assertLoginMethod(orgId: string, expected: LoginMethod): Promise<void> {
    const actual = await this.options.getLoginMethod?.(orgId)
    if (!actual || actual === expected) return
    if (expected === 'password') {
      throw new SudoworkIdentityError(403, '当前企业未开启用户名密码登录')
    }
    if (expected === 'sms') {
      throw new SudoworkIdentityError(403, '当前企业未开启手机验证码登录')
    }
    throw new SudoworkIdentityError(403, '当前企业未开启三方认证登录')
  }
}

function validateLegacyPassword(password: string): string | null {
  if (password.length < 8) return '密码长度不能少于 8 位'
  if (password.length > 20) return '密码长度不能超过 20 位'
  if (!/[A-Z]/.test(password)) return '密码必须包含大写字母'
  if (!/[a-z]/.test(password)) return '密码必须包含小写字母'
  if (!/\d/.test(password)) return '密码必须包含数字'
  return null
}
