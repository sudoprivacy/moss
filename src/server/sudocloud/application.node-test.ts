import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { createSudocloudApplication } from './application.js'
import { openSudocloudStore } from './store.js'
import { FakeRouter, MemoryKeyValueStore } from './testSupport.js'

const OPERATOR = { phone: '13900000000', password: 'Operator-Pass1' }
const directory = mkdtempSync(join(tmpdir(), 'sudocloud-app-test-'))
after(() => rmSync(directory, { recursive: true, force: true }))

async function setup(name: string) {
  const store = openSudocloudStore(join(directory, `${name}.db`))
  const kv = new MemoryKeyValueStore()
  const router = new FakeRouter()
  const codes = new Map<string, string>()
  const application = await createSudocloudApplication({
    config: {
      server: { host: '127.0.0.1', port: 0, publicBaseUrl: 'https://cloud.example.test', trustProxy: false },
      sudorouter: { baseUrl: 'https://router.example.test', modelServiceUrl: 'https://router.example.test/v1', adminUserId: '1', timeoutMs: 1000, preferredModels: ['gpt-5.4'] },
      recharge: { enabled: false, usdToCnyRate: 7.3, fuiou: { testMode: true, merchantCode: '', apiUrl: '', refundUrl: '', timeoutMs: 1000, merchantPrivateKeyFile: '', fuiouPublicKeyFile: '' } },
      sms: { delivery: 'log', codeLength: 6, expireMinutes: 5, sendIntervalSeconds: 60, maxPerDay: 10, tencent: { sdkAppId: '', signName: '', templateId: '', signId: '', region: '' } },
      operator: { phone: OPERATOR.phone, name: '运营' },
      operatorPassword: OPERATOR.password,
      legacyJwtSecret: 'test-legacy-jwt-secret-with-enough-length',
      secretKey: Buffer.alloc(32, 7),
    },
    auth: store.auth,
    kv,
    router,
    smsSender: { send: async message => { codes.set(message.phone, message.code) } },
    fetch: router.fetch,
  })
  const call = async (method: string, path: string, body?: unknown, token?: string, headers: Record<string, string> = {}) => {
    const response = await application.app.request(path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() as any }
  }
  const smsLogin = async (phone: string) => {
    assert.equal((await call('POST', '/api/v1/auth/send-code', { phone })).status, 200)
    return call('POST', '/api/v1/auth/login', { phone, code: codes.get(phone) })
  }
  const operator = (await call('POST', '/api/v1/admin/login', OPERATOR)).body.data.access_token as string
  const register = async (phone: string) => {
    const group = await call('POST', '/api/v1/admin/enterprises', { name: `组 ${phone}`, code: `g${phone}` }, operator)
    const invitation = await call('POST', '/api/v1/admin/invitation-codes', { enterprise_id: group.body.data.id, count: 1 }, operator)
    const handoff = await smsLogin(phone)
    assert.equal(handoff.body.need_register, true)
    const registered = await call('POST', '/api/v1/auth/register', {
      register_token: handoff.body.register_token, nickname: '客户', invitation_code: invitation.body.data.codes[0],
    })
    assert.equal(registered.status, 200, JSON.stringify(registered.body))
    return registered.body.data.access_token as string
  }
  return { store, router, call, smsLogin, operator, register, application }
}

describe('SudoCloud application', () => {
  test('publishes invitation-only registration and the device login entry', async () => {
    const { call, store } = await setup('config')
    const config = await call('GET', '/api/v1/system-config')
    assert.deepEqual(config.body.data.registration, { phone_enabled: true, invitation_required: true, auto_create_org: false })
    assert.equal(config.body.data.device_authorization.verification_uri, 'https://cloud.example.test/device')
    assert.equal(config.body.data.recharge_mode, 'disabled')
    store.close()
  })

  test('registers a customer with an invitation and opens a router account with the router-side starter credit', async () => {
    const { call, register, router, store } = await setup('register')
    const customer = await register('13800000001')
    const account = await call('GET', '/api/v1/account', undefined, customer)
    assert.equal(account.body.data.status, 'ready')
    assert.equal(account.body.data.balance_quota, router.quotaForNewUser, 'SudoCloud grants nothing on top of the router')
    assert.equal(account.body.data.balance_usd, 5)
    assert.match(account.body.data.key_masked, /^sk-.+\*\*\*\*/)
    store.close()
  })

  test('reports balance and usage from the router, and local-runtime returns the key and preferred model', async () => {
    const { call, register, router, store } = await setup('runtime')
    const customer = await register('13800000002')
    const runtime = await call('GET', '/api/v1/client/local-runtime', undefined, customer)
    assert.equal(runtime.body.localRuntime.status, 'ready')
    assert.equal(runtime.body.model_service_url, 'https://router.example.test/v1')
    assert.deepEqual(runtime.body.models, ['gpt-5.4', 'gpt-5.4-mini'], 'embedding models are not offered')
    assert.equal(runtime.body.scode_auto_model, 'gpt-5.4')
    router.consume(runtime.body.sudorouter_key, 1234)
    const account = await call('GET', '/api/v1/account', undefined, customer)
    assert.equal(account.body.data.used_quota, 1234)
    assert.equal(account.body.data.balance_quota, router.quotaForNewUser - 1234)
    const dashboard = await call('GET', '/api/v1/user/dashboard', undefined, customer)
    assert.equal(dashboard.body.data.usage_today.requests, 1)
    assert.equal((await call('GET', '/api/v1/client/local-runtime')).status, 401)
    store.close()
  })

  test('resets the key: the new key works and every older key is disabled', async () => {
    const { call, register, router, store } = await setup('reset')
    const customer = await register('13800000003')
    const first = (await call('GET', '/api/v1/account/key', undefined, customer)).body.data.key as string
    const reset = await call('POST', '/api/v1/account/key/reset', undefined, customer)
    assert.equal(reset.status, 200)
    assert.notEqual(reset.body.data.key, first)
    assert.equal(router.accepts(first), false)
    assert.equal(router.accepts(reset.body.data.key), true)
    assert.equal((await call('GET', '/api/v1/account/key', undefined, customer)).body.data.key, reset.body.data.key)
    const runtime = await call('GET', '/api/v1/client/local-runtime', undefined, customer)
    assert.equal(runtime.body.sudorouter_key, reset.body.data.key)
    store.close()
  })

  test('device authorization issues a session only after the signed-in customer approves', async () => {
    const { call, register, store } = await setup('device')
    const customer = await register('13800000004')
    const started = await call('POST', '/api/v1/oauth/device/code', { client_id: 'sudocode-bootstrap', device_name: 'ops-host' })
    assert.equal(started.status, 200)
    const grant = { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: started.body.device_code, client_id: 'sudocode-bootstrap' }
    assert.equal((await call('POST', '/api/v1/oauth/device/token', grant)).body.error, 'authorization_pending')
    const lookup = await call('GET', `/api/v1/oauth/device/requests/${started.body.user_code}`, undefined, customer)
    assert.equal(lookup.body.data.requester_host, 'ops-host')
    assert.equal((await call('POST', `/api/v1/oauth/device/requests/${started.body.user_code}/approve`, undefined, customer)).status, 200)
    const tokens = await call('POST', '/api/v1/oauth/device/token', grant)
    assert.equal(tokens.status, 200)
    assert.equal(tokens.body.token_type, 'Bearer')
    const runtime = await call('GET', '/api/v1/client/local-runtime', undefined, tokens.body.access_token)
    assert.equal(runtime.body.localRuntime.status, 'ready')
    assert.equal((await call('POST', '/api/v1/oauth/device/token', grant)).body.error, 'invalid_grant')
    store.close()
  })

  test('freezing a customer disables the router account, and unfreezing restores it', async () => {
    const { call, register, router, operator, smsLogin, store } = await setup('freeze')
    const customer = await register('13800000005')
    const key = (await call('GET', '/api/v1/account/key', undefined, customer)).body.data.key as string
    const users = await call('GET', '/api/v1/admin/users?page=1&page_size=20', undefined, operator)
    const target = (users.body.data.list ?? users.body.data).find((user: { phone: string }) => user.phone === '13800000005')
    assert.equal((await call('POST', `/api/v1/admin/users/${target.id}/manage`, { action: 'disable' }, operator)).status, 200)
    assert.equal(router.accepts(key), false)
    assert.equal((await call('GET', '/api/v1/account', undefined, customer)).status, 401)
    assert.equal((await smsLogin('13800000005')).body.success, false)
    assert.equal((await call('POST', `/api/v1/admin/users/${target.id}/manage`, { action: 'enable' }, operator)).status, 200)
    assert.equal(router.accepts(key), true)
    store.close()
  })

  test('operator point adjustments always change the router balance', async () => {
    const { call, register, router, operator, store } = await setup('points')
    const customer = await register('13800000006')
    const users = await call('GET', '/api/v1/admin/users?page=1&page_size=20', undefined, operator)
    const target = (users.body.data.list ?? users.body.data).find((user: { phone: string }) => user.phone === '13800000006')
    const adjusted = await call('POST', `/api/v1/admin/users/${target.id}/points`, { amount: 2000, operation: 'add', reason: '补偿' }, operator, { 'Idempotency-Key': 'points-1' })
    assert.equal(adjusted.status, 200, JSON.stringify(adjusted.body))
    const account = await call('GET', '/api/v1/account', undefined, customer)
    assert.equal(account.body.data.balance_quota, router.quotaForNewUser + 1_000_000)
    store.close()
  })

  test('customers cannot reach operator endpoints and operators have no router account', async () => {
    const { call, register, operator, store } = await setup('roles')
    const customer = await register('13800000007')
    assert.equal((await call('GET', '/api/v1/admin/users', undefined, customer)).status, 401)
    assert.equal((await call('PUT', '/api/v1/admin/system-config', { scode_auto_model: 'x' }, customer)).status, 401)
    assert.equal((await call('GET', '/api/v1/account', undefined, operator)).body.data.status, 'credential_pending')
    store.close()
  })

  test('operators change the deployment assistant model through system settings', async () => {
    const { call, register, operator, store } = await setup('settings')
    const customer = await register('13800000008')
    assert.equal((await call('PUT', '/api/v1/admin/system-config', { scode_auto_model: 'gpt-5.4-mini' }, operator)).status, 200)
    assert.equal((await call('GET', '/api/v1/system-config')).body.data.scode_auto_model, 'gpt-5.4-mini')
    assert.equal((await call('GET', '/api/v1/client/local-runtime', undefined, customer)).body.scode_auto_model, 'gpt-5.4-mini')
    assert.equal((await call('PUT', '/api/v1/admin/system-config', { recharge_mode: 'pay' }, operator)).status, 400, 'no payment adapter configured')
    store.close()
  })
})
