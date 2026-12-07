import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, test } from 'node:test'
import { createSudocloudApplication } from './application.js'
import { maskMatches, migrateMoss, MigrationError } from './migrateMoss.js'
import { openSudocloudStore } from './store.js'
import { FakeRouter, MemoryKeyValueStore } from './testSupport.js'

const directory = mkdtempSync(join(tmpdir(), 'sudocloud-migrate-test-'))
after(() => rmSync(directory, { recursive: true, force: true }))
const SECRET = Buffer.alloc(32, 9)
let sequence = 0

const config = {
  server: { host: '127.0.0.1', port: 0, publicBaseUrl: 'https://cloud.example.test', trustProxy: false },
  sudorouter: { baseUrl: 'https://router.example.test', modelServiceUrl: 'https://router.example.test/v1', adminUserId: '1', timeoutMs: 1000, preferredModels: ['gpt-5.4'] },
  recharge: { enabled: false, usdToCnyRate: 7.3, fuiou: { testMode: true, merchantCode: '', apiUrl: '', refundUrl: '', timeoutMs: 1000, merchantPrivateKeyFile: '', fuiouPublicKeyFile: '' } },
  sms: { delivery: 'log' as const, codeLength: 6, expireMinutes: 5, sendIntervalSeconds: 60, maxPerDay: 10, tencent: { sdkAppId: '', signName: '', templateId: '', signId: '', region: '' } },
  operator: { phone: '13900000000', name: '运营' },
  operatorPassword: 'Operator-Pass1',
  legacyJwtSecret: 'test-legacy-jwt-secret-with-enough-length',
  secretKey: SECRET,
}

async function boot(path: string, router: FakeRouter) {
  const store = openSudocloudStore(path)
  const codes = new Map<string, string>()
  const { app } = await createSudocloudApplication({
    config, auth: store.auth, kv: new MemoryKeyValueStore(), router,
    smsSender: { send: async message => { codes.set(message.phone, message.code) } }, fetch: router.fetch,
  })
  const call = async (method: string, route: string, body?: unknown, token?: string) => {
    const response = await app.request(route, {
      method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return response.json() as Promise<any>
  }
  const login = async (phone: string) => {
    await call('POST', '/api/v1/auth/send-code', { phone })
    return call('POST', '/api/v1/auth/login', { phone, code: codes.get(phone) })
  }
  return { store, call, login }
}

/** A moss-shaped database: customers with router accounts, but their keys live outside the database. */
async function mossFixture(customers: number) {
  const name = `case-${++sequence}`
  const router = new FakeRouter()
  const sourcePath = join(directory, `${name}-moss.db`)
  const app = await boot(sourcePath, router)
  const operator = (await app.call('POST', '/api/v1/admin/login', { phone: '13900000000', password: 'Operator-Pass1' })).data.access_token
  const group = await app.call('POST', '/api/v1/admin/enterprises', { name: '老客户', code: `old${sequence}` }, operator)
  const invitations = await app.call('POST', '/api/v1/admin/invitation-codes', { enterprise_id: group.data.id, count: customers }, operator)
  const keys = new Map<string, string>()
  const phones: string[] = []
  for (let index = 0; index < customers; index += 1) {
    const phone = `1380000${String(sequence).padStart(2, '0')}${String(index).padStart(2, '0')}`
    const handoff = await app.login(phone)
    const registered = await app.call('POST', '/api/v1/auth/register', { register_token: handoff.register_token, nickname: `客户${index}`, invitation_code: invitations.data.codes[index] })
    const key = (await app.call('GET', '/api/v1/account/key', undefined, registered.data.access_token)).data.key
    phones.push(phone)
    keys.set(phone, key)
  }
  app.store.close()
  // moss kept keys in Nexus and had no SudoCloud tables.
  const db = new DatabaseSync(sourcePath)
  const byUser = new Map<string, string>()
  for (const row of db.prepare(`SELECT u.id AS id, i.normalized_subject AS phone FROM users u
      JOIN user_auth_identities i ON i.user_id = u.id AND i.provider = 'phone'`).all() as Array<{ id: string; phone: string }>) {
    if (keys.has(row.phone)) byUser.set(row.id, keys.get(row.phone)!)
  }
  db.exec('DROP TABLE sudocloud_secrets; DROP TABLE sudocloud_settings; DROP TABLE sudocloud_device_authorizations')
  db.close()
  const fetched: string[] = []
  const source = (override: (userId: string) => string | undefined = () => undefined) => ({
    async fetchKey(userId: string) {
      fetched.push(userId)
      const key = override(userId) ?? byUser.get(userId)
      if (!key) throw new Error('not found')
      return key
    },
  })
  return { router, sourcePath, targetPath: join(directory, `${name}-sudocloud.db`), phones, keys, byUser, fetched, source }
}

describe('moss migration', () => {
  test('copies the database once and imports every key so customers keep working', async () => {
    const fixture = await mossFixture(3)
    const first = await migrateMoss({ mossDatabase: fixture.sourcePath, targetDatabase: fixture.targetPath, secretKey: SECRET, router: fixture.router, keys: fixture.source() })
    assert.equal(first.database, 'copied')
    assert.deepEqual({ ...first.keys, failed: first.keys.failed.length }, { total: 3, imported: 3, alreadyPresent: 0, failed: 0 })

    const migrated = await boot(fixture.targetPath, fixture.router)
    const session = await migrated.login(fixture.phones[0]!)
    assert.equal(session.success, true, 'customers sign in with their existing phone')
    assert.equal((await migrated.call('GET', '/api/v1/account/key', undefined, session.data.access_token)).data.key, fixture.keys.get(fixture.phones[0]!))
    const runtime = await migrated.call('GET', '/api/v1/client/local-runtime', undefined, session.data.access_token)
    assert.equal(runtime.localRuntime.status, 'ready')
    migrated.store.close()

    fixture.fetched.length = 0
    const second = await migrateMoss({ mossDatabase: fixture.sourcePath, targetDatabase: fixture.targetPath, secretKey: SECRET, router: fixture.router, keys: fixture.source() })
    assert.equal(second.database, 'already-migrated')
    assert.equal(second.keys.alreadyPresent, 3)
    assert.equal(fixture.fetched.length, 0, 're-running fetches nothing that is already migrated')
  })

  test('never overwrites a key changed after migration', async () => {
    const fixture = await mossFixture(1)
    await migrateMoss({ mossDatabase: fixture.sourcePath, targetDatabase: fixture.targetPath, secretKey: SECRET, router: fixture.router, keys: fixture.source() })
    const app = await boot(fixture.targetPath, fixture.router)
    const session = await app.login(fixture.phones[0]!)
    const reset = await app.call('POST', '/api/v1/account/key/reset', undefined, session.data.access_token)
    app.store.close()
    await migrateMoss({ mossDatabase: fixture.sourcePath, targetDatabase: fixture.targetPath, secretKey: SECRET, router: fixture.router, keys: fixture.source() })
    const after = await boot(fixture.targetPath, fixture.router)
    const again = await after.login(fixture.phones[0]!)
    assert.equal((await after.call('GET', '/api/v1/account/key', undefined, again.data.access_token)).data.key, reset.data.key)
    after.store.close()
  })

  test('rejects keys that do not belong to the customer and fills only the gaps on re-run', async () => {
    const fixture = await mossFixture(2)
    const [firstUser] = [...fixture.byUser.keys()]
    const wrong = await migrateMoss({
      mossDatabase: fixture.sourcePath, targetDatabase: fixture.targetPath, secretKey: SECRET, router: fixture.router,
      keys: fixture.source(userId => (userId === firstUser ? 'sk-notTheRightKey000000000000' : undefined)),
    })
    assert.equal(wrong.keys.imported, 1)
    assert.equal(wrong.keys.failed.length, 1)
    assert.match(wrong.keys.failed[0]!.reason, /不匹配/)
    fixture.fetched.length = 0
    const retry = await migrateMoss({ mossDatabase: fixture.sourcePath, targetDatabase: fixture.targetPath, secretKey: SECRET, router: fixture.router, keys: fixture.source() })
    assert.deepEqual({ imported: retry.keys.imported, alreadyPresent: retry.keys.alreadyPresent, failed: retry.keys.failed.length }, { imported: 1, alreadyPresent: 1, failed: 0 })
    assert.deepEqual(fixture.fetched, [firstUser])
  })

  test('migrates the database without a key source and reports what is missing', async () => {
    const fixture = await mossFixture(1)
    const report = await migrateMoss({ mossDatabase: fixture.sourcePath, targetDatabase: fixture.targetPath, secretKey: SECRET, router: fixture.router, keys: null })
    assert.equal(report.database, 'copied')
    assert.equal(report.keys.failed.length, 1)
  })

  test('dry run changes nothing', async () => {
    const fixture = await mossFixture(1)
    const report = await migrateMoss({ mossDatabase: fixture.sourcePath, targetDatabase: fixture.targetPath, secretKey: SECRET, router: fixture.router, keys: fixture.source(), dryRun: true })
    assert.equal(report.dryRun, true)
    assert.throws(() => new DatabaseSync(fixture.targetPath, { readOnly: true }))
  })

  test('refuses to overwrite a database SudoCloud created on its own', async () => {
    const fixture = await mossFixture(1)
    copyFileSync(fixture.sourcePath, fixture.targetPath)
    await assert.rejects(
      migrateMoss({ mossDatabase: fixture.sourcePath, targetDatabase: fixture.targetPath, secretKey: SECRET, router: fixture.router, keys: fixture.source() }),
      (error: unknown) => error instanceof MigrationError && /拒绝覆盖/.test(error.message),
    )
    const missing = join(directory, 'missing.db')
    await assert.rejects(migrateMoss({ mossDatabase: missing, targetDatabase: join(directory, 'x.db'), secretKey: SECRET, router: fixture.router, keys: null }), /找不到/)
  })

  test('matches masked router keys', () => {
    assert.equal(maskMatches('AbCd**********wxyz', 'sk-AbCdEFGHwxyz'), true)
    assert.equal(maskMatches('AbCd**********wxyz', 'AbCdEFGHwxyz'), true)
    assert.equal(maskMatches('AbCd**********wxyz', 'sk-AbCdEFGHwxyQ'), false)
    assert.equal(maskMatches('JbJn**', 'sk-JbJnRest'), true)
    assert.equal(maskMatches('**', 'anything'), false)
  })
})
