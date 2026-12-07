import type { Context, Hono } from 'hono'
import type { IdentityActor } from '../identity/organizationIdentityService.js'
import type { SudoworkLegacySession } from '../api/compat/sudowork/identityService.js'
import { SudocloudAccountError, type SudocloudAccountService } from './accountService.js'
import {
  DEVICE_GRANT_TYPE,
  DeviceAuthorizationError,
  type DeviceAuthorizationService,
} from './deviceAuthorization.js'

export interface SudocloudRouteOptions {
  getActor(token: string): Promise<IdentityActor | null> | IdentityActor | null
  startDeviceSession(input: { userId: string; deviceId?: string }): Promise<SudoworkLegacySession>
  accounts: SudocloudAccountService
  devices: DeviceAuthorizationService
  clientAddress(context: Context): string
}

/** Fixed-window limiter for unauthenticated or guessable endpoints. */
export class WindowLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>()
  constructor(private readonly limit: number, private readonly windowMs: number) {}
  allow(key: string, now = Date.now()): boolean {
    const entry = this.hits.get(key)
    if (!entry || entry.resetAt <= now) {
      if (this.hits.size > 10_000) this.hits.clear()
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs })
      return true
    }
    entry.count += 1
    return entry.count <= this.limit
  }
}

export function registerSudocloudRoutes(app: Hono, options: SudocloudRouteOptions): void {
  const deviceRequests = new WindowLimiter(10, 60_000)
  const codeLookups = new WindowLimiter(20, 60_000)

  const actorOf = async (context: Context): Promise<IdentityActor | null> => {
    const header = context.req.header('Authorization') ?? ''
    if (!header.startsWith('Bearer ')) return null
    const token = header.slice('Bearer '.length).trim()
    return token ? await options.getActor(token) : null
  }
  const unauthorized = (context: Context) => context.json({ success: false, msg: '未授权' }, 401)
  const accountFailure = (context: Context, error: unknown) => {
    if (error instanceof SudocloudAccountError) {
      return context.json({ success: false, code: error.code, msg: error.message }, error.statusCode as 400)
    }
    throw error
  }

  app.get('/healthz', context => context.json({ ok: true }))

  app.get('/api/v1/account', async (context) => {
    const actor = await actorOf(context)
    if (!actor) return unauthorized(context)
    try {
      context.header('Cache-Control', 'no-store')
      return context.json({ success: true, data: await options.accounts.summary(actor) })
    } catch (error) {
      return accountFailure(context, error)
    }
  })

  app.get('/api/v1/account/key', async (context) => {
    const actor = await actorOf(context)
    if (!actor) return unauthorized(context)
    try {
      context.header('Cache-Control', 'no-store')
      return context.json({ success: true, data: { key: await options.accounts.revealKey(actor) } })
    } catch (error) {
      return accountFailure(context, error)
    }
  })

  app.post('/api/v1/account/key/reset', async (context) => {
    const actor = await actorOf(context)
    if (!actor) return unauthorized(context)
    try {
      context.header('Cache-Control', 'no-store')
      return context.json({ success: true, data: await options.accounts.resetKey(actor) })
    } catch (error) {
      return accountFailure(context, error)
    }
  })

  app.get('/api/v1/client/local-runtime', async (context) => {
    const actor = await actorOf(context)
    if (!actor) return unauthorized(context)
    context.header('Cache-Control', 'no-store')
    return context.json(await options.accounts.clientRuntime(actor))
  })

  // RFC 8628 §3.1 device authorization request.
  app.post('/api/v1/oauth/device/code', async (context) => {
    const address = options.clientAddress(context)
    if (!deviceRequests.allow(address)) return oauthError(context, 429, 'slow_down', '请求过于频繁，请稍后再试')
    const body = await readOAuthBody(context)
    try {
      context.header('Cache-Control', 'no-store')
      return context.json(await options.devices.request({
        clientId: body.client_id ?? '',
        scope: body.scope,
        requesterIp: address,
        requesterAgent: context.req.header('User-Agent'),
        requesterHost: body.device_name,
      }))
    } catch (error) {
      return deviceFailure(context, error)
    }
  })

  // RFC 8628 §3.4 device access token request.
  app.post('/api/v1/oauth/device/token', async (context) => {
    const body = await readOAuthBody(context)
    if (body.grant_type !== DEVICE_GRANT_TYPE) return oauthError(context, 400, 'unsupported_grant_type', '不支持的授权类型')
    try {
      const approved = await options.devices.poll({ deviceCode: body.device_code ?? '', clientId: body.client_id ?? '' })
      const session = await options.startDeviceSession({ userId: approved.userId, deviceId: body.device_id || 'sudocode-bootstrap' })
      context.header('Cache-Control', 'no-store')
      return context.json({
        access_token: session.accessToken,
        refresh_token: session.refreshToken,
        token_type: 'Bearer',
        expires_in: session.expiresIn,
        scope: 'runtime',
      })
    } catch (error) {
      return deviceFailure(context, error)
    }
  })

  // Confirmation page: the signed-in user reviews the request, then decides.
  app.get('/api/v1/oauth/device/requests/:code', async (context) => {
    const actor = await actorOf(context)
    if (!actor) return unauthorized(context)
    if (!codeLookups.allow(actor.userId)) return context.json({ success: false, msg: '尝试次数过多，请稍后再试' }, 429)
    try {
      return context.json({ success: true, data: await options.devices.lookup(context.req.param('code')) })
    } catch (error) {
      return deviceFailure(context, error, true)
    }
  })

  for (const decision of ['approve', 'deny'] as const) {
    app.post(`/api/v1/oauth/device/requests/:code/${decision}`, async (context) => {
      const actor = await actorOf(context)
      if (!actor) return unauthorized(context)
      if (!codeLookups.allow(actor.userId)) return context.json({ success: false, msg: '尝试次数过多，请稍后再试' }, 429)
      try {
        await options.devices.decide({
          userCode: context.req.param('code'), userId: actor.userId, orgId: actor.orgId, approve: decision === 'approve',
        })
        return context.json({ success: true })
      } catch (error) {
        return deviceFailure(context, error, true)
      }
    })
  }
}

async function readOAuthBody(context: Context): Promise<Record<string, string | undefined>> {
  const type = context.req.header('Content-Type') ?? ''
  if (type.includes('application/x-www-form-urlencoded')) {
    const form = await context.req.parseBody()
    return Object.fromEntries(Object.entries(form).map(([key, value]) => [key, typeof value === 'string' ? value : undefined]))
  }
  const body = await context.req.json<Record<string, unknown>>().catch(() => ({}))
  return Object.fromEntries(Object.entries(body).map(([key, value]) => [key, typeof value === 'string' ? value : undefined]))
}

function oauthError(context: Context, status: number, error: string, description: string) {
  context.header('Cache-Control', 'no-store')
  return context.json({ error, error_description: description }, status as 400)
}

function deviceFailure(context: Context, error: unknown, legacyShape = false) {
  if (error instanceof DeviceAuthorizationError) {
    return legacyShape
      ? context.json({ success: false, code: error.error, msg: error.message }, error.statusCode as 400)
      : oauthError(context, error.statusCode, error.error, error.message)
  }
  if (error instanceof Error && 'statusCode' in error && typeof (error as { statusCode: unknown }).statusCode === 'number') {
    const status = (error as { statusCode: number }).statusCode
    return legacyShape
      ? context.json({ success: false, msg: error.message }, status as 400)
      : oauthError(context, status === 403 ? 400 : status, status === 403 ? 'access_denied' : 'invalid_grant', error.message)
  }
  throw error
}
