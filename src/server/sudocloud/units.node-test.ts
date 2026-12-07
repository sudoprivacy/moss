import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, test } from 'node:test'
import { SqliteDriver } from '../db/driver.js'
import { loadSudocloudConfig } from './config.js'
import { DeviceAuthorizationError, DeviceAuthorizationService, normalizeUserCode } from './deviceAuthorization.js'
import { SecretVault } from './secretVault.js'
import { SudocloudSettingsService } from './settings.js'
import { maskKey, normalizeKey, toUsd } from './accountService.js'

function driver() {
  return new SqliteDriver(new DatabaseSync(':memory:'))
}

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => error instanceof DeviceAuthorizationError && error.error === code)
}

describe('device authorization', () => {
  const setup = async () => {
    let now = 1_000_000
    const service = new DeviceAuthorizationService({ driver: driver(), verificationUri: 'https://cloud.test/device', clock: () => now })
    await service.initialize()
    return { service, advance: (ms: number) => { now += ms } }
  }

  test('issues an unambiguous user code and a verification link', async () => {
    const { service } = await setup()
    const request = await service.request({ clientId: 'sudocode-bootstrap', requesterIp: '10.0.0.5', requesterHost: 'ops' })
    assert.match(request.user_code, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/)
    assert.equal(request.verification_uri_complete, `https://cloud.test/device?code=${request.user_code}`)
    assert.equal(request.expires_in, 600)
    assert.equal(request.interval, 5)
    assert.ok(request.device_code.length >= 40)
    assert.equal(normalizeUserCode(' bcdf-ghjk '), 'BCDFGHJK')
  })

  test('rejects unknown clients and scopes', async () => {
    const { service } = await setup()
    await rejectsWith(service.request({ clientId: 'other' }), 'invalid_client')
    await rejectsWith(service.request({ clientId: 'sudocode-bootstrap', scope: 'admin' }), 'invalid_scope')
  })

  test('pending, slow_down, approval, single use', async () => {
    const { service, advance } = await setup()
    const request = await service.request({ clientId: 'sudocode-bootstrap' })
    const poll = () => service.poll({ deviceCode: request.device_code, clientId: 'sudocode-bootstrap' })
    await rejectsWith(poll(), 'authorization_pending')
    advance(1000)
    await rejectsWith(poll(), 'slow_down')
    advance(11_000)
    await rejectsWith(poll(), 'authorization_pending')
    await service.decide({ userCode: request.user_code, userId: 'u1', orgId: 'o1', approve: true })
    await assert.rejects(service.decide({ userCode: request.user_code, userId: 'u2', orgId: 'o1', approve: true }))
    advance(11_000)
    assert.deepEqual(await poll(), { userId: 'u1', orgId: 'o1' })
    await rejectsWith(poll(), 'invalid_grant')
    await rejectsWith(service.poll({ deviceCode: request.device_code, clientId: 'sudocode' }), 'invalid_grant')
  })

  test('denial and expiry', async () => {
    const { service, advance } = await setup()
    const denied = await service.request({ clientId: 'sudocode-bootstrap' })
    await service.decide({ userCode: denied.user_code, userId: 'u1', orgId: 'o1', approve: false })
    await rejectsWith(service.poll({ deviceCode: denied.device_code, clientId: 'sudocode-bootstrap' }), 'access_denied')
    const expired = await service.request({ clientId: 'sudocode-bootstrap' })
    advance(601_000)
    await rejectsWith(service.poll({ deviceCode: expired.device_code, clientId: 'sudocode-bootstrap' }), 'expired_token')
    await rejectsWith(service.lookup(expired.user_code), 'invalid_code')
    await rejectsWith(service.lookup('NOPE'), 'invalid_code')
  })
})

describe('secret vault', () => {
  test('round-trips, versions, and binds ciphertext to its owner', async () => {
    const db = driver()
    const vault = new SecretVault(db, Buffer.alloc(32, 1))
    await vault.initialize()
    await vault.putSecret('ns', 'user-1', 'sk-first', 'org:a')
    await vault.putSecret('ns', 'user-1', 'sk-second', 'org:a')
    assert.deepEqual(await vault.getSecret('ns', 'user-1', 'org:a'), { value: 'sk-second', status: 'enabled', version: 2 })
    assert.equal(await vault.getSecret('ns', 'user-1', 'org:b'), null, 'subject mismatch')
    assert.equal(await vault.getSecret('ns', 'missing'), null)
    const row = await db.get<{ ciphertext: string }>('SELECT ciphertext FROM sudocloud_secrets')
    assert.ok(!Buffer.from(row!.ciphertext, 'base64').toString('utf8').includes('sk-second'))
    // A row copied to another key does not decrypt.
    await db.run(`INSERT INTO sudocloud_secrets (namespace, secret_key, subject, nonce, ciphertext, version, updated_at)
      SELECT namespace, 'user-2', subject, nonce, ciphertext, version, updated_at FROM sudocloud_secrets WHERE secret_key = 'user-1'`)
    await assert.rejects(vault.getSecret('ns', 'user-2', 'org:a'))
    await assert.rejects(new SecretVault(db, Buffer.alloc(32, 2)).getSecret('ns', 'user-1', 'org:a'))
    assert.throws(() => new SecretVault(db, Buffer.alloc(16)))
  })
})

describe('settings', () => {
  const setup = async (paymentsAvailable = false) => {
    const service = new SudocloudSettingsService({
      driver: driver(),
      defaults: { recharge_mode: paymentsAvailable ? 'pay' : 'disabled', credit_application: { min_points: 100, max_points: 1000, allow_duplicate_pending: false }, scode_auto_model: '' },
      paymentsAvailable,
      routerRootUrl: 'https://router.test',
      deviceVerificationUri: 'https://cloud.test/device',
      platformOrganizationId: async () => 'platform',
    })
    await service.initialize()
    return service
  }
  const operator = { userId: 'op', orgId: 'platform', role: 'super_admin' }

  test('operators sign in with passwords and customers with SMS codes', async () => {
    const service = await setup()
    assert.equal(await service.getLoginMethod('platform'), 'password')
    assert.equal(await service.getLoginMethod('customer-group'), 'sms')
    assert.equal(await service.getLoginMethod(), 'sms')
  })

  test('validates and persists operator changes', async () => {
    const service = await setup()
    await service.update(operator, { recharge_mode: 'approve', credit_application: { min_points: 10, max_points: 500 }, scode_auto_model: 'gpt-5.4' })
    assert.deepEqual(await service.get(), {
      recharge_mode: 'approve', credit_application: { min_points: 10, max_points: 500, allow_duplicate_pending: false }, scode_auto_model: 'gpt-5.4',
    })
    assert.deepEqual(await service.getCreditApplicationPolicy(), { rechargeMode: 'approve', minPoints: 10, maxPoints: 500, allowDuplicatePending: false })
    await assert.rejects(service.update(operator, { recharge_mode: 'pay' }), /在线支付未配置/)
    await assert.rejects(service.update(operator, { credit_application: { min_points: 10, max_points: 5 } }), /范围无效/)
    await assert.rejects(service.update(operator, { scode_auto_model: 'two words' }), /模型名称无效/)
    await assert.rejects(service.update(operator, {}), /没有可更新/)
    await assert.rejects(service.update({ ...operator, role: 'admin' }, { scode_auto_model: 'x' }), /仅运营管理员/)
    await assert.rejects(service.update({ ...operator, organizationScoped: true }, { scode_auto_model: 'x' }), /仅运营管理员/)
  })

  test('online payment falls back to disabled when no payment adapter exists', async () => {
    const withPayments = await setup(true)
    assert.equal((await withPayments.getPublicConfig()).recharge_mode, 'pay')
    const without = await setup(false)
    assert.equal((await without.getPublicConfig()).recharge_mode, 'disabled')
  })
})

describe('config', () => {
  const env = {
    SUDOCLOUD_JWT_SECRET: 'x'.repeat(32), SUDOCLOUD_REDIS_URL: 'redis://localhost:6379',
    SUDOCLOUD_SECRET_KEY: 'ab'.repeat(32), SUDOROUTER_BASE_URL: 'https://router.test/',
  }
  test('reads secrets from the environment and derives the model service URL', () => {
    const config = loadSudocloudConfig(env, '/nonexistent')
    assert.equal(config.sudorouter.baseUrl, 'https://router.test')
    assert.equal(config.sudorouter.modelServiceUrl, 'https://router.test/v1')
    assert.equal(config.secretKey.length, 32)
    assert.equal(config.databasePath, '/nonexistent/data/sudocloud.db')
  })
  test('refuses to start without required secrets', () => {
    assert.throws(() => loadSudocloudConfig({ ...env, SUDOCLOUD_JWT_SECRET: 'short' }, '/nonexistent'), /JWT_SECRET/)
    assert.throws(() => loadSudocloudConfig({ ...env, SUDOCLOUD_REDIS_URL: '' }, '/nonexistent'), /REDIS_URL/)
    assert.throws(() => loadSudocloudConfig({ ...env, SUDOCLOUD_SECRET_KEY: 'abcd' }, '/nonexistent'), /SECRET_KEY/)
    assert.throws(() => loadSudocloudConfig({ ...env, SUDOCLOUD_CONFIG: 'missing.json' }, '/nonexistent'), /not found/)
  })
})

describe('account helpers', () => {
  test('formats keys and dollars', () => {
    assert.equal(normalizeKey('abc'), 'sk-abc')
    assert.equal(normalizeKey('sk-abc'), 'sk-abc')
    assert.equal(maskKey('abcdefghijklmnop'), 'sk-ab****mnop')
    assert.equal(maskKey('ab'), 'sk-****')
    assert.equal(toUsd(500_000), 1)
    assert.equal(toUsd(4), 0.000008)
  })
})
