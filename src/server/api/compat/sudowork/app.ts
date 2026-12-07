import { randomUUID } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { cors } from 'hono/cors'
import {
  SudoworkIdentityError,
  type SudoworkLegacySession,
  type SudoworkLegacyUser,
} from './identityService.js'
import { IdentityDomainError, type IdentityActor } from '../../../identity/organizationIdentityService.js'
import { SudoworkAdministrationError, type LegacyEnterpriseDto, type LegacyInvitationDto, type LegacyManagedUserDto } from './adminService.js'
import { SudocloudSettingsError } from '../../../sudocloud/settings.js'
import { SudoworkBillingError, type SudoworkBillingPort } from './billingService.js'
import { registerSudoworkBillingRoutes } from './billingRoutes.js'
import { BillingDomainError } from '../../../billing/types.js'
import { registerSudoworkLegacyUsageRoutes, type SudoworkLegacyUsagePort } from './legacyUsageRoutes.js'
import { SudoworkLegacyUsageError } from './legacyUsageService.js'
import { registerSudoworkLegacyAdminRoutes, type SudoworkLegacyAdminPort } from './legacyAdminRoutes.js'
import { createLegacyLoginRateLimit, type LegacyRateLimitStore } from './legacyRateLimit.js'

export interface SudoworkIdentityPort {
  loginByPassword(input: {
    phone: string
    password: string
    deviceId?: string
  }): Promise<SudoworkLegacySession>
  loginAdminByPassword(input: {
    phone: string
    password: string
    deviceId?: string
  }): Promise<SudoworkLegacySession>
  changePassword(input: {
    accessToken: string
    oldPassword: string
    newPassword: string
    oldPasswordError?: string
  }): Promise<void>
  getActor(accessToken: string): Promise<IdentityActor | null> | IdentityActor | null
  updateProfile(accessToken: string, nickname: string): Promise<SudoworkLegacyUser> | SudoworkLegacyUser
  loginByVerifiedPhone(input: {
    phone: string
    deviceId?: string
  }): Promise<
    | { needRegistration: true; registerToken: string; phone: string }
    | { needRegistration: false; session: SudoworkLegacySession }
  >
  registerByVerifiedPhone(input: {
    registerToken: string
    nickname: string
    invitationCode: string
    deviceId?: string
    idempotencyKey?: string
  }): Promise<{ needRegistration: false; session: SudoworkLegacySession }>
  registerByPassword(input: {
    phone: string
    password: string
    nickname: string
    invitationCode: string
    deviceId?: string
    idempotencyKey?: string
  }): Promise<SudoworkLegacySession>
  refresh(input: {
    refreshToken: string
    deviceId?: string
  }): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }>
  getProfile(accessToken: string): Promise<SudoworkLegacyUser | null> | SudoworkLegacyUser | null
  logout(input: {
    refreshToken?: string
    deviceId?: string
    accessToken?: string
    all?: boolean
  }): Promise<void>
}

export interface SudoworkAdministrationPort {
  listEnterprises(actor: IdentityActor): Promise<LegacyEnterpriseDto[]> | LegacyEnterpriseDto[]
  createEnterprise(input: {
    actor: IdentityActor
    name: string
    code: string
    creditPool?: number
    logo?: string | null
    appName?: string | null
    topName?: string | null
    aboutName?: string | null
    appCompanyName?: string | null
    loginDescription?: string | null
    idempotencyKey?: string
  }): Promise<Pick<LegacyEnterpriseDto, 'id'>> | Pick<LegacyEnterpriseDto, 'id'>
  updateEnterprise(input: {
    actor: IdentityActor
    enterpriseId: number
    name: string
    logo?: string | null
    appName?: string | null
    topName?: string | null
    aboutName?: string | null
    appCompanyName?: string | null
    loginDescription?: string | null
  }): Promise<void> | void
  deleteEnterprise(actor: IdentityActor, enterpriseId: number): Promise<void> | void
  listInvitationCodes(input: {
    actor: IdentityActor
    enterpriseId?: number
    status?: 0 | 1 | 2
    page?: number
    pageSize?: number
  }): Promise<{ items: LegacyInvitationDto[] | Array<Record<string, unknown>>; total: number; page: number; page_size: number }> | { items: LegacyInvitationDto[] | Array<Record<string, unknown>>; total: number; page: number; page_size: number }
  createInvitationCodes(input: {
    actor: IdentityActor
    enterpriseId?: number
    count: number
    initialQuotaUsd?: number | null
  }): Promise<{ codes: string[]; count: number }> | { codes: string[]; count: number }
  deleteInvitationCode(actor: IdentityActor, legacyId: number): Promise<boolean>
  listUsers(input: {
    actor: IdentityActor
    enterpriseId?: number
    status?: 0 | 1 | 2
    role?: 'SUPER_ADMIN' | 'ENTERPRISE_ADMIN' | 'USER'
    keyword?: string
  }): Promise<LegacyManagedUserDto[]> | LegacyManagedUserDto[]
  createPasswordUser(input: {
    actor: IdentityActor
    phone: string
    nickname?: string | null
    password?: string
    enterpriseId: number
    invitationCodeId: number
    idempotencyKey?: string
  }): Promise<{ id: number; phone: string; sudorouter_user_id: number | null; initial_points: number }> | { id: number; phone: string; sudorouter_user_id: number | null; initial_points: number }
  createPhoneUser(input: {
    actor: IdentityActor
    phone: string
    nickname?: string | null
    enterpriseId: number
    invitationCodeId: number
    idempotencyKey?: string
  }): Promise<{ id: number; phone: string; sudorouter_user_id: number | null; initial_points: number }> | { id: number; phone: string; sudorouter_user_id: number | null; initial_points: number }
  updateUser(input: {
    actor: IdentityActor
    userId: number
    nickname?: string | null
    status?: 0 | 1 | 2
    enterpriseId?: number
  }): Promise<void> | void
  setUserRole(input: {
    actor: IdentityActor
    userId: number
    role: 'ENTERPRISE_ADMIN' | 'USER'
  }): Promise<void> | void
  manageUser(input: { actor: IdentityActor; userId: number; action: 'enable' | 'disable' }): Promise<1 | 2> | 1 | 2
  deleteUser(actor: IdentityActor, legacyId: number): Promise<void> | void
  updatePasswordUser(input: {
    actor: IdentityActor
    userId: number
    nickname?: string | null
    status?: 0 | 1 | 2
    enterpriseId?: number
    password?: string
  }): Promise<void> | void
}

export interface SudoworkUserProjection {
  billingMode?: 'organization_shared'
  sudorouterKey: string | null
  modelServiceUrl: string
  models: string[]
  scodeAutoModel: string
  totalPoints?: number
  usedPoints?: number
  remainingPoints?: number
  bonusPoints?: number
  quota?: number
  usedQuota?: number
}

export interface SudoworkSmsPort {
  sendCode(phone: string): Promise<{
    success: boolean
    message?: string
    expire?: number
    nextSendIn?: number
    dailyRemaining?: number
  }>
  verifyCode(phone: string, code: string): Promise<{ success: boolean; message?: string }>
}

export interface SudoworkSystemConfigPort {
  getLoginMethod(orgId?: string): Promise<'sms' | 'password' | 'cas'>
  getPublicConfig(orgId?: string): Promise<Record<string, unknown>>
  getAdminConfig(actor: IdentityActor): Promise<Record<string, unknown>>
  update(actor: IdentityActor, body: Record<string, unknown>): Promise<void>
}

const EMPTY_PROJECTION: SudoworkUserProjection = {
  sudorouterKey: null,
  modelServiceUrl: '',
  models: [],
  scodeAutoModel: '',
  totalPoints: 0,
  usedPoints: 0,
  remainingPoints: 0,
  bonusPoints: 0,
  quota: 0,
  usedQuota: 0,
}

function bearerToken(header: string | undefined): string | null {
  if (!header?.startsWith('Bearer ')) return null
  const token = header.slice('Bearer '.length).trim()
  return token || null
}

export function createSudoworkCompatibilityApp(options: {
  identity: SudoworkIdentityPort
  organizationScopedAdmin?: boolean
  administration?: SudoworkAdministrationPort
  systemConfiguration?: SudoworkSystemConfigPort
  billing?: SudoworkBillingPort
  legacyUsage?: SudoworkLegacyUsagePort
  legacyAdministration?: SudoworkLegacyAdminPort
  rateLimit?: LegacyRateLimitStore
  loginMethod?: 'sms' | 'password' | 'cas'
  sms?: SudoworkSmsPort
  getUserProjection?: (user: SudoworkLegacyUser) => Promise<SudoworkUserProjection>
}): Hono {
  const app = new Hono()
  const loginMethod = async () => await options.systemConfiguration?.getLoginMethod() ?? options.loginMethod ?? 'password'
  const getProjection = options.getUserProjection ?? (async () => EMPTY_PROJECTION)

  app.use('*', cors())
  if (options.rateLimit) {
    const loginRateLimit = createLegacyLoginRateLimit(options.rateLimit)
    app.use('/api/v1/auth/login', loginRateLimit)
    app.use('/api/v1/auth/register', loginRateLimit)
    app.use('/api/v1/admin/login', loginRateLimit)
  }
  app.onError((error, context) => {
    if (error instanceof SudoworkIdentityError) {
      return context.json({ success: false, msg: error.message }, error.statusCode as 400)
    }
    if (error instanceof IdentityDomainError) {
      const status = error.code === 'FORBIDDEN' ? 403
        : error.code.endsWith('_NOT_FOUND') ? 404
          : 400
      const message = error.code === 'ORGANIZATION_NOT_FOUND' ? '企业不存在'
        : error.code === 'INVITATION_NOT_FOUND' ? '邀请码不存在'
          : error.code === 'USER_NOT_FOUND' ? '用户不存在'
            : error.code === 'INVITATION_NOT_AVAILABLE' ? '邀请码不存在或已被使用'
              : error.code === 'INVITATION_ORGANIZATION_MISMATCH' ? '邀请码不属于所选企业'
                : error.code === 'USERNAME_EXISTS' ? '用户名已存在'
                  : error.code === 'PHONE_EXISTS' ? '手机号已存在'
                    : error.code === 'LOGIN_TYPE_MISMATCH' ? '跨方式操作被拒绝:该用户不属于当前登录方式'
          : error.code === 'FORBIDDEN' ? '权限不足'
            : error.message
      return context.json({ success: false, msg: message }, status as 400)
    }
    if (error instanceof SudoworkAdministrationError) {
      return context.json({ success: false, msg: error.message }, error.statusCode as 400)
    }
    if (error instanceof SudocloudSettingsError) {
      return context.json({ success: false, msg: error.message }, error.statusCode as 400)
    }
    if (error instanceof SudoworkBillingError) {
      return context.json({ success: false, msg: error.message }, error.statusCode)
    }
    if (error instanceof BillingDomainError) {
      const status = error.code.includes('NOT_FOUND') || error.code === 'WALLET_NOT_FOUND' ? 404
        : error.code.includes('FORBIDDEN') ? 403
          : error.code.includes('PROVIDER_FAILED') || error.code.includes('SYNC_UNKNOWN') ? 500
            : 400
      return context.json({ success: false, msg: error.message }, status as 400)
    }
    if (error instanceof SudoworkLegacyUsageError) {
      return context.json({ success: false, msg: error.message, ...(error.data ? { data: error.data } : {}) }, error.statusCode as 400)
    }
    return context.json({ success: false, msg: '服务器内部错误' }, 500)
  })

  const writeSession = async (session: SudoworkLegacySession) => {
    const projection = await getProjection(session.user)
    return {
      success: true as const,
      data: {
        token: session.legacyToken,
        access_token: session.accessToken,
        refresh_token: session.refreshToken,
        expires_in: session.expiresIn,
        user: {
          id: session.user.id,
          phone: session.user.phone,
          nickname: session.user.nickname,
          role: session.user.role,
          status: session.user.status,
          enterprise_code: session.user.enterpriseCode,
          sudorouter_key: projection.sudorouterKey,
          model_service_url: projection.modelServiceUrl,
          models: projection.models,
          scode_auto_model: projection.scodeAutoModel,
          ...(projection.billingMode ? { billing_mode: projection.billingMode } : { points: {
            total: projection.totalPoints,
            used: projection.usedPoints,
            remaining: projection.remainingPoints,
            bonus: projection.bonusPoints,
          } }),
        },
      },
    }
  }

  app.post('/api/v1/auth/send-code', async (context) => {
    const body = await context.req.json<Record<string, unknown>>()
    const phone = typeof body.phone === 'string' ? body.phone : ''
    if (!phone) return context.json({ success: false, msg: '手机号不能为空' }, 400)
    if (!isValidPhone(phone)) return context.json({ success: false, msg: '手机号格式不正确' }, 400)
    if (!options.sms) return context.json({ success: false, msg: '短信服务未配置' }, 500)
    const result = await options.sms.sendCode(phone)
    if (!result.success) {
      return context.json({
        success: false,
        msg: result.message,
        next_send_in: result.nextSendIn,
      }, result.message?.includes('频繁') ? 429 : 500)
    }
    return context.json({
      success: true,
      msg: '验证码已发送',
      expire: result.expire,
      next_send_in: result.nextSendIn,
      daily_remaining: result.dailyRemaining,
    })
  })

  const loginBySms = async (
    context: Context,
    body: Record<string, unknown>,
  ) => {
    const phone = typeof body.phone === 'string' ? body.phone : ''
    const code = typeof body.code === 'string' ? body.code : ''
    if (!phone || !code) return context.json({ success: false, msg: '参数不完整' }, 400)
    if (!isValidPhone(phone)) return context.json({ success: false, msg: '手机号格式不正确' }, 400)
    if (!/^\d{6}$/.test(code)) return context.json({ success: false, msg: '验证码格式不正确' }, 400)
    if (!options.sms) return context.json({ success: false, msg: '短信服务未配置' }, 500)
    const verified = await options.sms.verifyCode(phone, code)
    if (!verified.success) {
      return context.json({ success: false, msg: verified.message }, 400)
    }
    const result = await options.identity.loginByVerifiedPhone({
      phone,
      deviceId: context.req.header('X-Device-Id') || 'default',
    })
    if (result.needRegistration) {
      return context.json({
        success: false,
        need_register: true,
        register_token: result.registerToken,
        phone: result.phone,
        msg: '用户不存在，请先注册',
      })
    }
    return context.json(await writeSession(result.session))
  }

  app.post('/api/v1/auth/login', async (context) => {
    const body = await context.req.json<Record<string, unknown>>()
    return loginBySms(context, body)
  })

  app.post('/api/v1/auth/register', async (context) => {
    const body = await context.req.json<Record<string, unknown>>()
    const registerToken = typeof body.register_token === 'string' ? body.register_token : ''
    const nickname = typeof body.nickname === 'string' ? body.nickname : ''
    const invitationCode = typeof body.invitation_code === 'string' ? body.invitation_code : ''
    if (!registerToken || !nickname || !invitationCode) {
      return context.json({ success: false, msg: '参数不完整' }, 400)
    }
    const result = await options.identity.registerByVerifiedPhone({
      registerToken,
      nickname,
      invitationCode,
      deviceId: context.req.header('X-Device-Id') || 'default',
      idempotencyKey: context.req.header('Idempotency-Key') || undefined,
    })
    return context.json(await writeSession(result.session))
  })

  app.post('/api/v1/admin/login', async (context) => {
    const body = await context.req.json<Record<string, unknown>>()
    const phone = typeof body.phone === 'string' ? body.phone : ''
    const password = typeof body.password === 'string' ? body.password : ''
    if (!phone || !password) {
      return context.json({ success: false, msg: '账号或密码不能为空' }, 400)
    }
    const session = await options.identity.loginAdminByPassword({
      phone,
      password,
      deviceId: context.req.header('X-Device-Id') || 'default',
    })
    return context.json({
      success: true,
      data: {
        token: session.legacyToken,
        access_token: session.accessToken,
        refresh_token: session.refreshToken,
        expires_in: session.expiresIn,
        user: {
          id: session.user.id,
          phone: session.user.phone,
          nickname: session.user.nickname,
          role: session.user.role,
          avatar: null,
          enterprise_id: session.user.enterpriseId,
          tenant_id: session.user.enterpriseCode,
        },
      },
    })
  })

  const changePassword = async (
    context: Context,
    oldPasswordLabel: '旧密码' | '原始密码',
  ) => {
    const token = bearerToken(context.req.header('Authorization'))
    if (!token) return context.json({ success: false, msg: '未授权' }, 401)
    const body = await context.req.json<Record<string, unknown>>()
    const oldPassword = typeof body.oldPassword === 'string' ? body.oldPassword : ''
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : ''
    if (!oldPassword || !newPassword) {
      return context.json({ success: false, msg: `${oldPasswordLabel}和新密码不能为空` }, 400)
    }
    await options.identity.changePassword({
      accessToken: token,
      oldPassword,
      newPassword,
      oldPasswordError: `${oldPasswordLabel}错误`,
    })
    return context.json({ success: true, msg: '密码修改成功' })
  }

  app.post('/api/v1/admin/change-password', (context) => changePassword(context, '旧密码'))
  app.post('/api/v1/auth/change-password', (context) => {
    return changePassword(context, '原始密码')
  })

  const getAuthenticatedActor = async (authorization: string | undefined): Promise<IdentityActor | null> => {
    const token = bearerToken(authorization)
    if (!token) return null
    const actor = await options.identity.getActor(token)
    return actor && options.organizationScopedAdmin
      ? { ...actor, organizationScoped: true }
      : actor
  }

  const getAdminActor = async (authorization: string | undefined): Promise<IdentityActor | null> => {
    const actor = await getAuthenticatedActor(authorization)
    return actor && (actor.role === 'super_admin' || actor.role === 'admin') ? actor : null
  }

  app.get('/api/v1/admin/enterprises', async (context) => {
    const actor = await getAdminActor(context.req.header('Authorization'))
    if (!actor) return context.json({ success: false, msg: '未授权' }, 401)
    if (!options.administration) return context.json({ success: false, msg: '服务器内部错误' }, 500)
    return context.json({ success: true, data: await options.administration.listEnterprises(actor) })
  })

  app.post('/api/v1/admin/enterprises', async (context) => {
    const actor = await getAdminActor(context.req.header('Authorization'))
    if (!actor) return context.json({ success: false, msg: '未授权' }, 401)
    if (!options.administration) return context.json({ success: false, msg: '服务器内部错误' }, 500)
    const body = await context.req.json<Record<string, unknown>>()
    const name = typeof body.name === 'string' ? body.name : ''
    const code = typeof body.code === 'string' ? body.code : ''
    if (!name || !code) return context.json({ success: false, msg: '企业名称和企业码不能为空' }, 400)
    const created = await options.administration.createEnterprise({
      actor, name, code,
      creditPool: typeof body.credit_pool === 'number' ? body.credit_pool : undefined,
      logo: typeof body.logo === 'string' ? body.logo : null,
      appName: typeof body.app_name === 'string' ? body.app_name : null,
      topName: typeof body.top_name === 'string' ? body.top_name : null,
      aboutName: typeof body.about_name === 'string' ? body.about_name : null,
      appCompanyName: typeof body.app_company_name === 'string' ? body.app_company_name : null,
      loginDescription: typeof body.login_desp === 'string' ? body.login_desp : null,
      idempotencyKey: context.req.header('Idempotency-Key') || undefined,
    })
    return context.json({ success: true, data: created, msg: '企业创建成功' })
  })

  app.put('/api/v1/admin/enterprises/:id', async (context) => {
    const actor = await getAdminActor(context.req.header('Authorization'))
    if (!actor) return context.json({ success: false, msg: '未授权' }, 401)
    if (!options.administration) return context.json({ success: false, msg: '服务器内部错误' }, 500)
    const body = await context.req.json<Record<string, unknown>>()
    const name = typeof body.name === 'string' ? body.name : ''
    if (!name) return context.json({ success: false, msg: '企业名称不能为空' }, 400)
    await options.administration.updateEnterprise({
      actor, enterpriseId: Number(context.req.param('id')), name,
      logo: typeof body.logo === 'string' ? body.logo : null,
      appName: typeof body.app_name === 'string' ? body.app_name : null,
      topName: typeof body.top_name === 'string' ? body.top_name : null,
      aboutName: typeof body.about_name === 'string' ? body.about_name : null,
      appCompanyName: typeof body.app_company_name === 'string' ? body.app_company_name : null,
      loginDescription: typeof body.login_desp === 'string' ? body.login_desp : null,
    })
    return context.json({ success: true, msg: '企业更新成功' })
  })

  app.delete('/api/v1/admin/enterprises/:id', async (context) => {
    const actor = await getAdminActor(context.req.header('Authorization'))
    if (!actor) return context.json({ success: false, msg: '未授权' }, 401)
    if (!options.administration) return context.json({ success: false, msg: '服务器内部错误' }, 500)
    await options.administration.deleteEnterprise(actor, Number(context.req.param('id')))
    return context.json({ success: true, msg: '企业删除成功' })
  })

  app.get('/api/v1/admin/invitation-codes/available', async (context) => {
    const actor = await getAdminActor(context.req.header('Authorization'))
    if (!actor) return context.json({ success: false, msg: '未授权' }, 401)
    if (!options.administration) return context.json({ success: false, msg: '服务器内部错误' }, 500)
    const enterpriseId = Number(context.req.query('enterprise_id'))
    if (!Number.isInteger(enterpriseId) || enterpriseId <= 0) {
      return context.json({ success: false, msg: '请指定企业ID' }, 400)
    }
    const result = await options.administration.listInvitationCodes({
      actor, enterpriseId, status: 0, page: 1, pageSize: 100,
    })
    return context.json({
      success: true,
      data: result.items.map((item) => ({ id: item.id, code: item.code })),
    })
  })

  app.get('/api/v1/admin/invitation-codes', async (context) => {
    const actor = await getAdminActor(context.req.header('Authorization'))
    if (!actor) return context.json({ success: false, msg: '未授权' }, 401)
    if (!options.administration) return context.json({ success: false, msg: '服务器内部错误' }, 500)
    const enterpriseIdValue = context.req.query('enterprise_id')
    const statusValue = context.req.query('status')
    const result = await options.administration.listInvitationCodes({
      actor,
      enterpriseId: enterpriseIdValue ? Number.parseInt(enterpriseIdValue, 10) : undefined,
      status: statusValue ? Number.parseInt(statusValue, 10) as 0 | 1 | 2 : undefined,
      page: Number.parseInt(context.req.query('page') || '1', 10),
      pageSize: Number.parseInt(context.req.query('page_size') || '20', 10),
    })
    return context.json({ success: true, data: result })
  })

  app.post('/api/v1/admin/invitation-codes', async (context) => {
    const actor = await getAdminActor(context.req.header('Authorization'))
    if (!actor) return context.json({ success: false, msg: '未授权' }, 401)
    if (!options.administration) return context.json({ success: false, msg: '服务器内部错误' }, 500)
    const body = await context.req.json<Record<string, unknown>>()
    const enterpriseId = body.enterprise_id == null || body.enterprise_id === ''
      ? undefined
      : Number(body.enterprise_id)
    const initialQuotaUsd = body.initial_quota_usd == null || body.initial_quota_usd === ''
      ? null
      : Number(body.initial_quota_usd)
    if (initialQuotaUsd !== null && (!Number.isFinite(initialQuotaUsd) || initialQuotaUsd < 0)) {
      return context.json({ success: false, msg: '注册赠送额度必须是大于等于 0 的数字' }, 400)
    }
    const result = await options.administration.createInvitationCodes({
      actor,
      enterpriseId,
      count: Number(body.count) || 1,
      initialQuotaUsd,
    })
    return context.json({
      success: true,
      data: result,
      msg: `成功创建 ${result.count} 个邀请码`,
    })
  })

  app.delete('/api/v1/admin/invitation-codes/:id', async (context) => {
    const actor = await getAdminActor(context.req.header('Authorization'))
    if (!actor) return context.json({ success: false, msg: '未授权' }, 401)
    if (!options.administration) return context.json({ success: false, msg: '服务器内部错误' }, 500)
    const deleted = await options.administration.deleteInvitationCode(actor, Number(context.req.param('id')))
    if (!deleted) return context.json({ success: false, msg: '邀请码已被使用，无法删除' }, 400)
    return context.json({ success: true, msg: '邀请码删除成功' })
  })

  app.get('/api/v1/admin/users', async (context) => {
    const actor = await getAdminActor(context.req.header('Authorization'))
    if (!actor) return context.json({ success: false, msg: '未授权' }, 401)
    if (!options.administration) return context.json({ success: false, msg: '服务器内部错误' }, 500)
    const enterpriseId = context.req.query('enterprise_id')
    const status = context.req.query('status')
    const role = context.req.query('role') as 'SUPER_ADMIN' | 'ENTERPRISE_ADMIN' | 'USER' | undefined
    const users = await options.administration.listUsers({
      actor,
      enterpriseId: enterpriseId ? Number.parseInt(enterpriseId, 10) : undefined,
      status: status ? Number.parseInt(status, 10) as 0 | 1 | 2 : undefined,
      role,
      keyword: context.req.query('keyword')?.trim().slice(0, 50),
    })
    return context.json({ success: true, data: users })
  })

  app.post('/api/v1/admin/users', async (context) => {
    const actor = await getAdminActor(context.req.header('Authorization'))
    if (!actor) return context.json({ success: false, msg: '未授权' }, 401)
    if (actor.role !== 'super_admin') {
      return context.json({ success: false, msg: '只有超级管理员可以创建用户' }, 403)
    }
    if (!options.administration) return context.json({ success: false, msg: '服务器内部错误' }, 500)
    const body = await context.req.json<Record<string, unknown>>()
    const phone = typeof body.phone === 'string' ? body.phone : ''
    const enterpriseId = Number(body.enterprise_id)
    const invitationCodeId = Number(body.invitation_code_id)
    if (!phone || !Number.isInteger(enterpriseId)) {
      return context.json({ success: false, msg: '手机号和所属企业不能为空' }, 400)
    }
    if (!Number.isInteger(invitationCodeId)) {
      return context.json({ success: false, msg: '请选择邀请码' }, 400)
    }
    const result = await options.administration.createPhoneUser({
      actor,
      phone,
      nickname: typeof body.nickname === 'string' ? body.nickname : null,
      enterpriseId,
      invitationCodeId,
      idempotencyKey: context.req.header('Idempotency-Key') || undefined,
    })
    return context.json({ success: true, msg: '用户创建成功', data: result })
  })

  app.put('/api/v1/admin/users/:id', async (context) => {
    const actor = await getAdminActor(context.req.header('Authorization'))
    if (!actor) return context.json({ success: false, msg: '未授权' }, 401)
    if (actor.role !== 'super_admin') {
      return context.json({ success: false, msg: '只有超级管理员可以编辑用户' }, 403)
    }
    if (!options.administration) return context.json({ success: false, msg: '服务器内部错误' }, 500)
    const body = await context.req.json<Record<string, unknown>>()
    await options.administration.updateUser({
      actor,
      userId: Number(context.req.param('id')),
      nickname: typeof body.nickname === 'string' ? body.nickname : undefined,
      status: typeof body.status === 'number' ? body.status as 0 | 1 | 2 : undefined,
      enterpriseId: typeof body.enterprise_id === 'number' ? body.enterprise_id : undefined,
    })
    return context.json({ success: true, msg: '用户信息更新成功' })
  })

  app.post('/api/v1/admin/users/:id/role', async (context) => {
    const actor = await getAdminActor(context.req.header('Authorization'))
    if (!actor) return context.json({ success: false, msg: '未授权' }, 401)
    if (!options.administration) return context.json({ success: false, msg: '服务器内部错误' }, 500)
    const body = await context.req.json<Record<string, unknown>>()
    const role = body.role
    if (role === 'SUPER_ADMIN') {
      return context.json({ success: false, msg: '无法将用户设置为超级管理员' }, 400)
    }
    if (role !== 'USER' && role !== 'ENTERPRISE_ADMIN') {
      return context.json({ success: false, msg: '无效的角色' }, 400)
    }
    await options.administration.setUserRole({ actor, userId: Number(context.req.param('id')), role })
    return context.json({ success: true, msg: '角色更新成功' })
  })

  app.post('/api/v1/admin/users/:id/manage', async (context) => {
    const actor = await getAdminActor(context.req.header('Authorization'))
    if (!actor) return context.json({ success: false, msg: '未授权' }, 401)
    if (!options.administration) return context.json({ success: false, msg: '服务器内部错误' }, 500)
    const body = await context.req.json<Record<string, unknown>>()
    const action = body.action
    if (action !== 'enable' && action !== 'disable') {
      return context.json({ success: false, msg: '无效的操作，请使用 enable 或 disable' }, 400)
    }
    const status = await options.administration.manageUser({
      actor, userId: Number(context.req.param('id')), action,
    })
    return context.json({
      success: true,
      msg: action === 'enable' ? '用户已启用' : '用户已禁用',
      data: { status },
    })
  })

  app.delete('/api/v1/admin/users/:id', async (context) => {
    const actor = await getAdminActor(context.req.header('Authorization'))
    if (!actor) return context.json({ success: false, msg: '未授权' }, 401)
    if (actor.role !== 'super_admin') {
      return context.json({ success: false, msg: '只有超级管理员可以删除用户' }, 403)
    }
    if (!options.administration) return context.json({ success: false, msg: '服务器内部错误' }, 500)
    await options.administration.deleteUser(actor, Number(context.req.param('id')))
    return context.json({ success: true, msg: '用户删除成功，所有关联数据已清除' })
  })

  app.get('/api/v1/admin/system-config', async (context) => {
    const actor = await getAdminActor(context.req.header('Authorization'))
    if (!actor) return context.json({ success: false, msg: '未授权' }, 401)
    if (!options.systemConfiguration) return context.json({ success: false, msg: '服务器内部错误' }, 500)
    return context.json({ success: true, data: await options.systemConfiguration.getAdminConfig(actor) })
  })

  app.put('/api/v1/admin/system-config', async (context) => {
    const actor = await getAdminActor(context.req.header('Authorization'))
    if (!actor) return context.json({ success: false, msg: '未授权' }, 401)
    if (!options.systemConfiguration) return context.json({ success: false, msg: '服务器内部错误' }, 500)
    await options.systemConfiguration.update(actor, await context.req.json<Record<string, unknown>>())
    return context.json({ success: true, msg: '系统配置更新成功' })
  })

  app.get('/api/v1/system-config', async (context) => {
    const actor = await getAuthenticatedActor(context.req.header('Authorization'))
    return context.json({
      success: true,
      data: await options.systemConfiguration?.getPublicConfig(actor?.orgId) ?? {
        login_method: await loginMethod() === 'sms' ? 0 : 1,
        sudorouter_baseurl: '', scode_auto_model: '',
        recharge_mode: 'disabled', credit_application: { enabled: 0 },
      },
    })
  })

  app.post('/api/v1/auth/refresh', async (context) => {
    const body = await context.req.json<Record<string, unknown>>()
    const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : ''
    if (!refreshToken) {
      return context.json({ success: false, msg: 'refresh_token 不能为空' }, 400)
    }
    const refreshed = await options.identity.refresh({
      refreshToken,
      deviceId: typeof body.device_id === 'string' ? body.device_id : context.req.header('X-Device-Id') || 'default',
    })
    return context.json({
      success: true,
      access_token: refreshed.accessToken,
      refresh_token: refreshed.refreshToken,
      expires_in: refreshed.expiresIn,
    })
  })

  app.post('/api/v1/auth/logout', async (context) => {
    const body = await context.req.json<Record<string, unknown>>()
    const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : undefined
    const all = body.all === true
    if (!refreshToken && !all) {
      return context.json({ success: false, msg: '参数不完整' }, 400)
    }
    await options.identity.logout({
      refreshToken,
      deviceId: typeof body.device_id === 'string' ? body.device_id : context.req.header('X-Device-Id') || 'default',
      accessToken: bearerToken(context.req.header('Authorization')) ?? undefined,
      all,
    })
    return context.json({ success: true, msg: '注销成功' })
  })

  app.get('/api/v1/user/profile', async (context) => {
    const token = bearerToken(context.req.header('Authorization'))
    const user = token ? await options.identity.getProfile(token) : null
    if (!user) return context.json({ success: false, msg: '未授权' }, 401)
    const projection = await getProjection(user)
    return context.json({
      success: true,
      data: {
        id: user.id,
        phone: user.phone,
        nickname: user.nickname,
        role: user.role,
        status: user.status,
        enterprise_id: user.enterpriseId,
        enterprise_code: user.enterpriseCode,
        ...(projection.billingMode ? { billing_mode: projection.billingMode } : {
        bonus_points: projection.bonusPoints,
        remaining_points: projection.remainingPoints,
        used_points: projection.usedPoints,
        quota: projection.quota,
        used_quota: projection.usedQuota,
        }),
      },
    })
  })

  app.post('/api/v1/user/update-profile', async (context) => {
    const token = bearerToken(context.req.header('Authorization'))
    if (!token) return context.json({ success: false, msg: '未授权' }, 401)
    const body = await context.req.json<Record<string, unknown>>()
    const nickname = typeof body.nickname === 'string' ? body.nickname.trim() : ''
    if (!nickname) return context.json({ success: false, msg: '昵称不能为空' }, 400)
    await options.identity.updateProfile(token, nickname)
    return context.json({ success: true, msg: '昵称已更新' })
  })

  registerSudoworkBillingRoutes(app, {
    billing: options.billing,
    getActor: getAuthenticatedActor,
    getAdminActor,
  })

  registerSudoworkLegacyUsageRoutes(app, {
    usage: options.legacyUsage,
    getActor: getAuthenticatedActor,
    getAdminActor,
  })
  registerSudoworkLegacyAdminRoutes(app, {
    administration: options.legacyAdministration,
    billing: options.billing,
    getAdminActor,
  })

  return app
}

function isValidPhone(phone: string): boolean {
  if (phone.length === 11) return phone.startsWith('1') && /^\d{11}$/.test(phone)
  if (phone.length >= 13 && phone.startsWith('+86')) {
    const national = phone.slice(3)
    return national.length === 11 && national.startsWith('1') && /^\d{11}$/.test(national)
  }
  return false
}
