import { readFileSync, existsSync } from 'node:fs'
import { join, normalize, resolve, sep } from 'node:path'
import { serve, type ServerType } from '@hono/node-server'
import { getConnInfo } from '@hono/node-server/conninfo'
import type { Context, Hono } from 'hono'
import { createRedisLegacyTokenStore } from '../api/compat/sudowork/redisLegacyStore.js'
import { SudorouterAdapter } from '../billing/sudorouterAdapter.js'
import { FuiouAdapter } from '../billing/fuiouAdapter.js'
import { createTencentSmsSender } from '../identity/tencentSmsSender.js'
import { logPhoneVerificationCode } from '../auth/phoneAuth.js'
import type { SudocloudConfig } from './config.js'
import { openSudocloudStore } from './store.js'
import { createSudocloudApplication } from './application.js'

export interface RunningSudocloud {
  port: number
  url: string
  app: Hono
  stop(): Promise<void>
}

export async function startSudocloudServer(config: SudocloudConfig): Promise<RunningSudocloud> {
  if (!config.sudorouter.baseUrl || !config.sudorouterApiToken) {
    throw new Error('SudoRouter is required: set sudorouter.baseUrl (or SUDOROUTER_BASE_URL) and SUDOROUTER_API_TOKEN')
  }
  if (!config.server.publicBaseUrl) throw new Error('server.publicBaseUrl (or SUDOCLOUD_PUBLIC_BASE_URL) is required')
  if (config.sms.delivery === 'tencent' && !(config.smsSecretId && config.smsSecretKey)) {
    throw new Error('sms.delivery=tencent requires TENCENT_SMS_SECRET_ID and TENCENT_SMS_SECRET_KEY')
  }

  const store = openSudocloudStore(config.databasePath)
  const redis = createRedisLegacyTokenStore(config.redisUrl)
  try {
    const fuiou = config.recharge.fuiou
    const payment = config.recharge.enabled ? new FuiouAdapter({
      merchantCode: fuiou.merchantCode,
      merchantPrivateKey: readKey(fuiou.merchantPrivateKeyFile),
      fuiouPublicKey: readKey(fuiou.fuiouPublicKeyFile),
      callbackUrl: `${config.server.publicBaseUrl}/api/v1/recharge/callback`,
      baseUrl: fuiou.apiUrl || undefined,
      refundUrl: fuiou.refundUrl || undefined,
      timeoutMs: fuiou.timeoutMs,
      testMode: fuiou.testMode,
    }) : undefined
    if (config.sms.delivery === 'log') {
      console.warn('[SudoCloud] SMS delivery=log: verification codes are written to the server log. Development only.')
    }
    const clientAddress = (context: Context) => {
      if (config.server.trustProxy) {
        const forwarded = context.req.header('X-Forwarded-For')?.split(',')[0]?.trim()
        if (forwarded) return forwarded
      }
      try {
        return getConnInfo(context).remote.address ?? 'unknown'
      } catch {
        return 'unknown'
      }
    }
    const { app } = await createSudocloudApplication({
      config,
      auth: store.auth,
      kv: redis.store,
      router: new SudorouterAdapter({
        baseUrl: config.sudorouter.baseUrl,
        apiToken: config.sudorouterApiToken,
        adminUserId: config.sudorouter.adminUserId,
        timeoutMs: config.sudorouter.timeoutMs,
      }),
      smsSender: config.sms.delivery === 'log'
        ? { send: async message => logPhoneVerificationCode(message.phone, message.code) }
        : createTencentSmsSender({
          secretId: config.smsSecretId, secretKey: config.smsSecretKey,
          sdkAppId: config.sms.tencent.sdkAppId, signName: config.sms.tencent.signName,
          templateId: config.sms.tencent.templateId, signId: config.sms.tencent.signId, region: config.sms.tencent.region,
        }),
      payment,
      clientAddress,
    })
    registerWebApp(app, config.webRoot)

    const server = await listen(app, config.server.host, config.server.port)
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : config.server.port
    console.info(`[SudoCloud] listening on http://${config.server.host}:${port} (public ${config.server.publicBaseUrl})`)
    return {
      port,
      url: `http://127.0.0.1:${port}`,
      app,
      stop: async () => {
        await new Promise<void>(done => server.close(() => done()))
        await redis.close().catch(() => undefined)
        store.close()
      },
    }
  } catch (error) {
    await redis.close().catch(() => undefined)
    store.close()
    throw error
  }
}

function listen(app: Hono, hostname: string, port: number): Promise<ServerType> {
  return new Promise((resolveServer, reject) => {
    const server = serve({ fetch: app.fetch, hostname, port }, () => resolveServer(server))
    server.once('error', reject)
  })
}

function readKey(path: string): string {
  if (!path) throw new Error('Recharge is enabled but a Fuiou key file is not configured')
  return readFileSync(path, 'utf8')
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2',
}

/** The portal, device page and console are one single-page app. */
function registerWebApp(app: Hono, webRoot: string): void {
  const root = resolve(webRoot)
  const index = join(root, 'index.html')
  app.get('*', (context) => {
    const path = new URL(context.req.url).pathname
    if (path.startsWith('/api/')) return context.json({ success: false, msg: 'Not Found' }, 404)
    const candidate = normalize(join(root, decodeURIComponent(path)))
    if (candidate.startsWith(root + sep) && existsSync(candidate) && !candidate.endsWith(sep)) {
      try {
        const body = readFileSync(candidate)
        const extension = candidate.slice(candidate.lastIndexOf('.'))
        const immutable = path.startsWith('/assets/')
        return new Response(body, { headers: {
          'Content-Type': CONTENT_TYPES[extension] ?? 'application/octet-stream',
          'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        } })
      } catch {
        // A directory or unreadable file falls through to the app shell.
      }
    }
    if (!existsSync(index)) return context.text('SudoCloud web app is not built (web/dist missing).', 503)
    return new Response(readFileSync(index), { headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    } })
  })
}
