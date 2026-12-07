import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod/v4'

/**
 * SudoCloud configuration. Non-secret settings come from a JSON file
 * (SUDOCLOUD_CONFIG, default ./sudocloud.json); every secret comes only from
 * the environment so a leaked config file cannot authenticate anything.
 */
const fileSchema = z.object({
  server: z.object({
    host: z.string().default('0.0.0.0'),
    port: z.number().int().min(0).max(65535).default(43200),
    /** Public origin used in device-login links and payment callbacks, without a trailing slash. */
    publicBaseUrl: z.string().default(''),
    /** Trust X-Forwarded-For from a reverse proxy when reading client addresses. */
    trustProxy: z.boolean().default(false),
  }).default({ host: '0.0.0.0', port: 43200, publicBaseUrl: '', trustProxy: false }),
  storage: z.object({
    dataDir: z.string().default('./data'),
  }).default({ dataDir: './data' }),
  sms: z.object({
    delivery: z.enum(['log', 'tencent']).default('log'),
    codeLength: z.number().int().min(4).max(8).default(6),
    expireMinutes: z.number().int().min(1).max(30).default(5),
    sendIntervalSeconds: z.number().int().min(10).max(600).default(60),
    maxPerDay: z.number().int().min(1).max(100).default(10),
    tencent: z.object({
      sdkAppId: z.string().default(''),
      signName: z.string().default(''),
      templateId: z.string().default(''),
      signId: z.string().default(''),
      region: z.string().default('ap-guangzhou'),
    }).default({ sdkAppId: '', signName: '', templateId: '', signId: '', region: 'ap-guangzhou' }),
  }).default({
    delivery: 'log', codeLength: 6, expireMinutes: 5, sendIntervalSeconds: 60, maxPerDay: 10,
    tencent: { sdkAppId: '', signName: '', templateId: '', signId: '', region: 'ap-guangzhou' },
  }),
  sudorouter: z.object({
    /** Management API root of SudoRouter (new-api), e.g. https://api.sudorouter.ai */
    baseUrl: z.string().default(''),
    /** OpenAI-compatible base URL customers call, e.g. https://api.sudorouter.ai/v1 */
    modelServiceUrl: z.string().default(''),
    adminUserId: z.string().default('1'),
    timeoutMs: z.number().int().min(1000).max(60_000).default(10_000),
    /** First available entry becomes the deployment assistant's default model. */
    preferredModels: z.array(z.string()).default(['gpt-5.4', 'gpt-5.4-mini']),
  }).default({ baseUrl: '', modelServiceUrl: '', adminUserId: '1', timeoutMs: 10_000, preferredModels: ['gpt-5.4', 'gpt-5.4-mini'] }),
  recharge: z.object({
    enabled: z.boolean().default(false),
    usdToCnyRate: z.number().positive().default(7.3),
    fuiou: z.object({
      testMode: z.boolean().default(true),
      merchantCode: z.string().default(''),
      apiUrl: z.string().default(''),
      refundUrl: z.string().default(''),
      timeoutMs: z.number().int().default(15_000),
      /** PEM file paths; the merchant private key path may also come from FUIOU_MERCHANT_PRIVATE_KEY_FILE. */
      merchantPrivateKeyFile: z.string().default(''),
      fuiouPublicKeyFile: z.string().default(''),
    }).default({ testMode: true, merchantCode: '', apiUrl: '', refundUrl: '', timeoutMs: 15_000, merchantPrivateKeyFile: '', fuiouPublicKeyFile: '' }),
  }).default({
    enabled: false, usdToCnyRate: 7.3,
    fuiou: { testMode: true, merchantCode: '', apiUrl: '', refundUrl: '', timeoutMs: 15_000, merchantPrivateKeyFile: '', fuiouPublicKeyFile: '' },
  }),
  /** Operator console account (super admin). The password comes from SUDOCLOUD_OPERATOR_PASSWORD. */
  operator: z.object({
    phone: z.string().default(''),
    name: z.string().default('运营管理员'),
  }).default({ phone: '', name: '运营管理员' }),
  /** Directory with the built web app (portal, device page, console). */
  webRoot: z.string().default('./web/dist'),
})

export type SudocloudFileConfig = z.infer<typeof fileSchema>

export interface SudocloudConfig extends SudocloudFileConfig {
  configPath: string | null
  dataDir: string
  databasePath: string
  databaseUrl: string
  redisUrl: string
  legacyJwtSecret: string
  sudorouterApiToken: string
  operatorPassword: string
  smsSecretId: string
  smsSecretKey: string
  /** 32-byte key (base64 or hex) that encrypts stored SudoRouter keys. */
  secretKey: Buffer
}

export function loadSudocloudConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): SudocloudConfig {
  const configPath = env.SUDOCLOUD_CONFIG?.trim() ? resolve(cwd, env.SUDOCLOUD_CONFIG.trim()) : join(cwd, 'sudocloud.json')
  const exists = existsSync(configPath)
  if (env.SUDOCLOUD_CONFIG?.trim() && !exists) throw new Error(`SudoCloud config not found: ${configPath}`)
  const raw = exists ? JSON.parse(readFileSync(configPath, 'utf8')) as unknown : {}
  const parsed = fileSchema.parse(raw)
  const base = exists ? dirname(configPath) : cwd
  const within = (path: string) => isAbsolute(path) ? path : resolve(base, path)

  if (env.SUDOCLOUD_PORT) parsed.server.port = Number(env.SUDOCLOUD_PORT)
  if (env.SUDOCLOUD_PUBLIC_BASE_URL) parsed.server.publicBaseUrl = env.SUDOCLOUD_PUBLIC_BASE_URL
  if (env.SUDOROUTER_BASE_URL) parsed.sudorouter.baseUrl = env.SUDOROUTER_BASE_URL
  if (env.SUDOROUTER_MODEL_SERVICE_URL) parsed.sudorouter.modelServiceUrl = env.SUDOROUTER_MODEL_SERVICE_URL
  if (env.SUDOROUTER_ADMIN_USER_ID) parsed.sudorouter.adminUserId = env.SUDOROUTER_ADMIN_USER_ID
  parsed.server.publicBaseUrl = parsed.server.publicBaseUrl.replace(/\/+$/, '')
  parsed.sudorouter.baseUrl = parsed.sudorouter.baseUrl.replace(/\/+$/, '')
  parsed.sudorouter.modelServiceUrl = (parsed.sudorouter.modelServiceUrl || (parsed.sudorouter.baseUrl ? `${parsed.sudorouter.baseUrl}/v1` : '')).replace(/\/+$/, '')
  if (parsed.recharge.fuiou.merchantPrivateKeyFile) parsed.recharge.fuiou.merchantPrivateKeyFile = within(parsed.recharge.fuiou.merchantPrivateKeyFile)
  if (parsed.recharge.fuiou.fuiouPublicKeyFile) parsed.recharge.fuiou.fuiouPublicKeyFile = within(parsed.recharge.fuiou.fuiouPublicKeyFile)
  if (env.FUIOU_MERCHANT_PRIVATE_KEY_FILE) parsed.recharge.fuiou.merchantPrivateKeyFile = env.FUIOU_MERCHANT_PRIVATE_KEY_FILE
  if (env.FUIOU_PUBLIC_KEY_FILE) parsed.recharge.fuiou.fuiouPublicKeyFile = env.FUIOU_PUBLIC_KEY_FILE

  const dataDir = within(env.SUDOCLOUD_DATA_DIR?.trim() || parsed.storage.dataDir)
  const legacyJwtSecret = env.SUDOCLOUD_JWT_SECRET?.trim() ?? ''
  if (legacyJwtSecret.length < 32) throw new Error('SUDOCLOUD_JWT_SECRET must be set (at least 32 characters)')
  const redisUrl = env.SUDOCLOUD_REDIS_URL?.trim() ?? ''
  if (!redisUrl) throw new Error('SUDOCLOUD_REDIS_URL must be set')
  const secretKey = parseSecretKey(env.SUDOCLOUD_SECRET_KEY ?? '')

  return {
    ...parsed,
    webRoot: within(env.SUDOCLOUD_WEB_ROOT?.trim() || parsed.webRoot),
    configPath: exists ? configPath : null,
    dataDir,
    databasePath: join(dataDir, 'sudocloud.db'),
    databaseUrl: env.SUDOCLOUD_DATABASE_URL?.trim() ?? '',
    redisUrl,
    legacyJwtSecret,
    sudorouterApiToken: env.SUDOROUTER_API_TOKEN?.trim() ?? '',
    operatorPassword: env.SUDOCLOUD_OPERATOR_PASSWORD ?? '',
    smsSecretId: env.TENCENT_SMS_SECRET_ID?.trim() ?? '',
    smsSecretKey: env.TENCENT_SMS_SECRET_KEY?.trim() ?? '',
    secretKey,
  }
}

function parseSecretKey(value: string): Buffer {
  const trimmed = value.trim()
  const key = /^[0-9a-f]{64}$/i.test(trimmed) ? Buffer.from(trimmed, 'hex') : Buffer.from(trimmed, 'base64')
  if (key.length !== 32) throw new Error('SUDOCLOUD_SECRET_KEY must be 32 bytes (64 hex characters or base64)')
  return key
}
