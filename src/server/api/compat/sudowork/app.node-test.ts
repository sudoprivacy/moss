import assert from 'node:assert/strict'
import { createDecipheriv } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, mock, test } from 'node:test'
import type { SudoworkLegacyUser } from './identityService.js'
import type {
  SudoworkAdministrationPort,
  SudoworkIdentityPort,
  SudoworkSystemConfigPort,
} from './app.js'

const testHome = mkdtempSync(join(os.tmpdir(), 'moss-compat-app-test-'))
const homedirMock = mock.method(os, 'homedir', () => testHome)
syncBuiltinESMExports()
const { SudoworkIdentityError } = await import('./identityService.js')
const { SudoworkAdministrationError } = await import('./adminService.js')
const { createSudoworkCompatibilityApp } = await import('./app.js')
const { AuthCenterDb, hashPassword } = await import('../../../authCenter/db.js')
const { createIdentityTestRepository } = await import('../../../testing/compatibilityRepositories.js')
after(() => {
  homedirMock.mock.restore()
  syncBuiltinESMExports()
  rmSync(testHome, { recursive: true, force: true })
})

const user: SudoworkLegacyUser = {
  id: 17,
  phone: '13800000000',
  nickname: '旧用户',
  role: 'USER',
  status: 1,
  enterpriseId: 9,
  enterpriseCode: 'ENT-A',
}

function createIdentity(): SudoworkIdentityPort {
  return {
    async loginByPassword(input) {
      if (input.password !== 'correct') throw new SudoworkIdentityError(401, '账号或密码错误')
      return {
        accessToken: 'access-token', legacyToken: 'legacy-token', refreshToken: 'refresh-token',
        expiresIn: 7_200, user,
      }
    },
    async loginAdminByPassword(input) {
      if (input.phone === 'regular') throw new SudoworkIdentityError(404, '账号不存在')
      if (input.password !== 'correct') throw new SudoworkIdentityError(401, '密码错误')
      return {
        accessToken: 'admin-access', legacyToken: 'admin-legacy', refreshToken: 'admin-refresh',
        expiresIn: 7_200, user: { ...user, role: 'ENTERPRISE_ADMIN' },
      }
    },
    async changePassword(input) {
      if (input.oldPassword !== 'correct') {
        throw new SudoworkIdentityError(401, input.oldPasswordError ?? '原始密码错误')
      }
    },
    getActor(token) {
      return token === 'admin-access'
        ? { userId: 'admin-a', orgId: 'org-a', role: 'super_admin' }
        : token === 'access-token'
          ? { userId: 'user-a', orgId: 'org-a', role: 'user' }
          : null
    },
    updateProfile(token, nickname) {
      if (token !== 'access-token') throw new SudoworkIdentityError(401, '未授权')
      return { ...user, nickname }
    },
    async registerByPassword() {
      return {
        accessToken: 'registered-access', legacyToken: 'registered-legacy',
        refreshToken: 'registered-refresh', expiresIn: 7_200,
        user: { ...user, id: 18, phone: 'new-user', nickname: '新用户' },
      }
    },
    async loginByVerifiedPhone(input) {
      if (input.phone === '13900000000') {
        return { needRegistration: true as const, registerToken: 'register-token', phone: input.phone }
      }
      return {
        needRegistration: false as const,
        session: {
          accessToken: 'sms-access', legacyToken: 'sms-legacy', refreshToken: 'sms-refresh',
          expiresIn: 7_200, user,
        },
      }
    },
    async registerByVerifiedPhone() {
      return {
        needRegistration: false as const,
        session: {
          accessToken: 'phone-access', legacyToken: 'phone-legacy', refreshToken: 'phone-refresh',
          expiresIn: 7_200, user: { ...user, id: 19, phone: '13900000000' },
        },
      }
    },
    async refresh(input) {
      if (input.refreshToken !== 'refresh-token') {
        throw new SudoworkIdentityError(401, 'refresh_token 无效或已过期')
      }
      return { accessToken: 'access-two', refreshToken: 'refresh-two', expiresIn: 7_200 }
    },
    getProfile(token) {
      return token === 'access-token' ? user : null
    },
    async logout() {},
  }
}

function createApp(
  loginMethod: 'sms' | 'password' | 'cas' = 'password',
  systemConfig?: { skillhubBaseUrl?: string },
  extra: Partial<Parameters<typeof createSudoworkCompatibilityApp>[0]> = {},
) {
  const systemConfiguration: SudoworkSystemConfigPort = {
    async getLoginMethod() { return loginMethod },
    async getPublicConfig() {
      return {
        login_method: loginMethod === 'sms' ? 0 : 1,
        sudorouter_baseurl: systemConfig?.skillhubBaseUrl?.replace(/\/+$/, '') ?? '', scode_auto_model: '',
        recharge_mode: 'disabled', credit_application: { enabled: 0 },
      }
    },
    async getAdminConfig() { return { login_method: 1, sms_configured: true } },
    async update() {},
  }
  const administration: SudoworkAdministrationPort = {
    listEnterprises() {
      return [{
        id: 9, name: '企业 A', code: 'ENT-A', credit_pool: 10_000, logo: null,
        app_name: '应用 A', top_name: null, about_name: null, app_company_name: null,
        login_desp: null, userCount: 1,
      }]
    },
    createEnterprise() { return { id: 10 } },
    updateEnterprise() {},
    deleteEnterprise() {},
    listInvitationCodes(input) {
      return {
        items: [{ id: 31, code: 'CODE-A', enterprise_id: input.enterpriseId ?? 9 }],
        total: 1, page: input.page ?? 1, page_size: input.pageSize ?? 20,
      }
    },
    createInvitationCodes() { return { codes: ['CODE-A'], count: 1 } },
    async deleteInvitationCode() { return true },
    listUsers() {
      return [{
        id: 17, phone: '13800000000', nickname: '旧用户', enterprise_id: 9,
        enterprise_name: '企业 A', role: 'USER', status: 1, invitation_code: 'CODE-A',
        quota: 100, used_quota: 25, balance: 75, balance_usd: 0.15, used_usd: 0.05, balance_synced_at: 1, login_type: 1, created_at: 1,
      }]
    },
    createPasswordUser() {
      return { id: 18, phone: 'new-user', sudorouter_user_id: null, initial_points: 50 }
    },
    createPhoneUser() {
      return { id: 19, phone: '13900000000', sudorouter_user_id: null, initial_points: 50 }
    },
    updateUser() {},
    setUserRole() {},
    manageUser(input) { return input.action === 'enable' ? 1 : 2 },
    deleteUser() {},
    updatePasswordUser() {},
  }
  return createSudoworkCompatibilityApp({
    identity: createIdentity(),
    administration,
    systemConfiguration,
    loginMethod,
    sms: {
      async sendCode() {
        return { success: true, expire: 300, nextSendIn: 60, dailyRemaining: 9 }
      },
      async verifyCode(_phone, code) {
        return code === '123456'
          ? { success: true }
          : { success: false, message: '验证码错误' }
      },
    },
    getUserProjection: async () => ({
      sudorouterKey: 'sk-router-key',
      modelServiceUrl: 'https://models.example.test/v1',
      models: ['model-a'],
      scodeAutoModel: 'model-a',
      totalPoints: 100,
      usedPoints: 25,
      remainingPoints: 75,
      bonusPoints: 10,
      quota: 75_000,
      usedQuota: 25_000,
    }),
    ...extra,
  })
}

void describe('Sudowork compatibility Hono app', () => {
  void test('maps legacy administration domain errors to the old JSON error envelope', async () => {
    const app = createApp('password', undefined, {
      legacyAdministration: {
        approveUser() { throw new SudoworkAdministrationError(403, '无权操作该用户') },
      } as never,
    })
    const response = await app.request('/api/v1/admin/approve', {
      method: 'POST',
      headers: { authorization: 'Bearer admin-access', 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 7 }),
    })
    assert.equal(response.status, 403)
    assert.deepEqual(await response.json(), { success: false, msg: '无权操作该用户' })
  })

  void test('Moss 运营入口把超级管理员标记为当前组织作用域，旧入口保持全局语义', async () => {
    const received: Array<Record<string, unknown>> = []
    const administration = {
      listInvitationCodes(input: { actor: Record<string, unknown> }) {
        received.push(input.actor)
        return { items: [], total: 0, page: 1, page_size: 20 }
      },
    } as never
    const legacy = createApp('password', undefined, { administration })
    const operations = createApp('password', undefined, {
      administration,
      organizationScopedAdmin: true,
    } as never)
    const headers = { authorization: 'Bearer admin-access' }

    await legacy.request('/api/v1/admin/invitation-codes', { headers })
    await operations.request('/api/v1/admin/invitation-codes', { headers })

    assert.equal(received[0]?.organizationScoped, undefined)
    assert.equal(received[1]?.organizationScoped, true)
  })

  void test('keeps legacy validation and authentication errors', async () => {
    const app = createApp()
    const missing = await app.request('/api/v1/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })
    assert.equal(missing.status, 400)
    assert.deepEqual(await missing.json(), { success: false, msg: '账号或密码不能为空' })

    const wrong = await app.request('/api/v1/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: '13800000000', password: 'wrong' }),
    })
    assert.equal(wrong.status, 401)
    assert.deepEqual(await wrong.json(), { success: false, msg: '密码错误' })

    const removed = await app.request('/api/v1/auth/login-by-config', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: '13800000000', password: 'correct' }),
    })
    assert.equal(removed.status, 404, 'customers sign in with SMS codes only')

    const unauthorized = await app.request('/api/v1/user/profile')
    assert.equal(unauthorized.status, 401)
    assert.deepEqual(await unauthorized.json(), { success: false, msg: '未授权' })
  })

  void test('keeps refresh, profile, and logout contracts', async () => {
    const app = createApp()
    const refresh = await app.request('/api/v1/auth/refresh', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: 'refresh-token', device_id: 'desktop-a' }),
    })
    assert.deepEqual(await refresh.json(), {
      success: true, access_token: 'access-two', refresh_token: 'refresh-two', expires_in: 7_200,
    })

    const profile = await app.request('/api/v1/user/profile', {
      headers: { authorization: 'Bearer access-token' },
    })
    assert.deepEqual(await profile.json(), {
      success: true,
      data: {
        id: 17,
        phone: '13800000000',
        nickname: '旧用户',
        role: 'USER',
        status: 1,
        enterprise_id: 9,
        enterprise_code: 'ENT-A',
        bonus_points: 10,
        remaining_points: 75,
        used_points: 25,
        quota: 75_000,
        used_quota: 25_000,
      },
    })

    const logout = await app.request('/api/v1/auth/logout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer access-token' },
      body: JSON.stringify({ all: true }),
    })
    assert.deepEqual(await logout.json(), { success: true, msg: '注销成功' })
  })

  void test('keeps SMS send, login handoff, and verified registration contracts', async () => {
    const app = createApp()
    const sent = await app.request('/api/v1/auth/send-code', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: '13900000000' }),
    })
    assert.deepEqual(await sent.json(), {
      success: true, msg: '验证码已发送', expire: 300, next_send_in: 60, daily_remaining: 9,
    })

    const login = await app.request('/api/v1/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: '13900000000', code: '123456' }),
    })
    assert.deepEqual(await login.json(), {
      success: false,
      need_register: true,
      register_token: 'register-token',
      phone: '13900000000',
      msg: '用户不存在，请先注册',
    })

    const registered = await app.request('/api/v1/auth/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        register_token: 'register-token', nickname: '手机用户', invitation_code: 'PHONE-INVITE',
      }),
    })
    assert.equal(registered.status, 200)
    const registeredBody = await registered.json() as Record<string, any>
    assert.equal(registeredBody.data.access_token, 'phone-access')
    assert.equal(registeredBody.data.user.id, 19)
  })

  void test('keeps legacy administrator login and password-change responses', async () => {
    const app = createApp()
    const login = await app.request('/api/v1/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-device-id': 'admin-a' },
      body: JSON.stringify({ phone: 'admin', password: 'correct' }),
    })
    assert.equal(login.status, 200)
    assert.deepEqual(await login.json(), {
      success: true,
      data: {
        token: 'admin-legacy', access_token: 'admin-access', refresh_token: 'admin-refresh',
        expires_in: 7_200,
        user: {
          id: 17, phone: '13800000000', nickname: '旧用户', role: 'ENTERPRISE_ADMIN',
          avatar: null, enterprise_id: 9, tenant_id: 'ENT-A',
        },
      },
    })

    const changed = await app.request('/api/v1/auth/change-password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer admin-access' },
      body: JSON.stringify({ oldPassword: 'correct', newPassword: 'AnotherPass456' }),
    })
    assert.deepEqual(await changed.json(), { success: true, msg: '密码修改成功' })

    const adminChanged = await app.request('/api/v1/admin/change-password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer admin-access' },
      body: JSON.stringify({ oldPassword: 'wrong', newPassword: 'AnotherPass456' }),
    })
    assert.equal(adminChanged.status, 401)
    assert.deepEqual(await adminChanged.json(), { success: false, msg: '旧密码错误' })
  })

  void test('keeps enterprise and invitation administration contracts', async () => {
    const app = createApp()
    const headers = { authorization: 'Bearer admin-access', 'content-type': 'application/json' }
    const enterprises = await app.request('/api/v1/admin/enterprises', { headers })
    assert.deepEqual(await enterprises.json(), {
      success: true,
      data: [{
        id: 9, name: '企业 A', code: 'ENT-A', credit_pool: 10_000, logo: null,
        app_name: '应用 A', top_name: null, about_name: null, app_company_name: null,
        login_desp: null, userCount: 1,
      }],
    })

    const created = await app.request('/api/v1/admin/invitation-codes', {
      method: 'POST', headers,
      body: JSON.stringify({ count: 1, enterprise_id: 9, initial_quota_usd: 12.5 }),
    })
    assert.deepEqual(await created.json(), {
      success: true, data: { codes: ['CODE-A'], count: 1 }, msg: '成功创建 1 个邀请码',
    })

    const listed = await app.request('/api/v1/admin/invitation-codes?enterprise_id=9&page=1&page_size=20', {
      headers,
    })
    assert.deepEqual(await listed.json(), {
      success: true,
      data: { items: [{ id: 31, code: 'CODE-A', enterprise_id: 9 }], total: 1, page: 1, page_size: 20 },
    })
  })

  void test('keeps legacy user administration routes on the unified user model', async () => {
    const app = createApp()
    const headers = { authorization: 'Bearer admin-access', 'content-type': 'application/json' }
    const listed = await app.request('/api/v1/admin/users?enterprise_id=9&status=1&keyword=旧', { headers })
    assert.equal(listed.status, 200)
    assert.equal((await listed.json() as any).data[0].id, 17)

    const smsCreated = await createApp('sms').request('/api/v1/admin/users', {
      method: 'POST', headers,
      body: JSON.stringify({
        phone: '13900000000', nickname: '手机用户', enterprise_id: 9, invitation_code_id: 31,
      }),
    })
    assert.equal(smsCreated.status, 200)

    const managed = await app.request('/api/v1/admin/users/17/manage', {
      method: 'POST', headers, body: JSON.stringify({ action: 'disable' }),
    })
    assert.deepEqual(await managed.json(), {
      success: true, msg: '用户已禁用', data: { status: 2 },
    })

    const role = await app.request('/api/v1/admin/users/17/role', {
      method: 'POST', headers, body: JSON.stringify({ role: 'ENTERPRISE_ADMIN' }),
    })
    assert.deepEqual(await role.json(), { success: true, msg: '角色更新成功' })

    const deleted = await app.request('/api/v1/admin/users/17', { method: 'DELETE', headers })
    assert.deepEqual(await deleted.json(), { success: true, msg: '用户删除成功，所有关联数据已清除' })
  })

  void test('updates the current profile through the canonical user', async () => {
    const app = createApp()
    const response = await app.request('/api/v1/user/update-profile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer access-token' },
      body: JSON.stringify({ nickname: ' 新昵称 ' }),
    })
    assert.deepEqual(await response.json(), { success: true, msg: '昵称已更新' })
  })

})
