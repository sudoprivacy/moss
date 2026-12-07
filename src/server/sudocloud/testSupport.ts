/** In-memory stand-ins for Redis and SudoRouter, used by the SudoCloud tests. */
import type { QuotaSnapshot, SudorouterTokenSummary, SudorouterUsageLog, SudorouterUserAccount } from '../billing/sudorouterAdapter.js'
import type { SudocloudKeyValueStore, SudocloudRouterPort } from './application.js'

export class MemoryKeyValueStore implements SudocloudKeyValueStore {
  private readonly values = new Map<string, { value: string; expiresAt: number }>()

  constructor(private readonly clock: () => number = Date.now) {}

  private live(key: string) {
    const entry = this.values.get(key)
    if (!entry) return null
    if (entry.expiresAt <= this.clock()) {
      this.values.delete(key)
      return null
    }
    return entry
  }

  async setex(key: string, seconds: number, value: string): Promise<void> {
    this.values.set(key, { value, expiresAt: this.clock() + seconds * 1000 })
  }

  async keys(pattern: string): Promise<string[]> {
    const regex = new RegExp(`^${pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
    return [...this.values.keys()].filter(key => this.live(key) && regex.test(key))
  }

  async get(key: string): Promise<string | null> {
    return this.live(key)?.value ?? null
  }

  async del(...keys: string[]): Promise<void> {
    for (const key of keys) this.values.delete(key)
  }

  async rotate(oldKey: string, newKey: string, seconds: number, value: string): Promise<boolean> {
    if (!this.live(oldKey)) return false
    this.values.delete(oldKey)
    await this.setex(newKey, seconds, value)
    return true
  }

  async ttl(key: string): Promise<number> {
    const entry = this.live(key)
    return entry ? Math.ceil((entry.expiresAt - this.clock()) / 1000) : -2
  }

  async incrementWithExpiry(key: string, seconds: number): Promise<number> {
    const entry = this.live(key)
    const next = Number(entry?.value ?? 0) + 1
    this.values.set(key, { value: String(next), expiresAt: entry?.expiresAt ?? this.clock() + seconds * 1000 })
    return next
  }
}

interface FakeUser { id: number; username: string; quota: number; used: number; enabled: boolean }
interface FakeToken { id: number; userId: number; key: string; name: string; enabled: boolean }

/** Implements the SudoRouter management API surface SudoCloud uses, plus key checks for model calls. */
export class FakeRouter implements SudocloudRouterPort {
  readonly users = new Map<number, FakeUser>()
  readonly tokens: FakeToken[] = []
  readonly logs: Array<SudorouterUsageLog & { userId: number }> = []
  quotaForNewUser = 2_500_000
  private nextUser = 100
  private nextToken = 1

  async getUser(externalUserId: string): Promise<QuotaSnapshot | null> {
    const user = this.users.get(Number(externalUserId))
    return user ? { externalUserId: String(user.id), quotaUnits: user.quota, usedQuotaUnits: user.used } : null
  }

  async changeQuota(input: { externalUserId: string; deltaUnits: number }): Promise<{ success: boolean; error?: string }> {
    const user = this.users.get(Number(input.externalUserId))
    if (!user) return { success: false, error: 'user not found' }
    user.quota += input.deltaUnits
    return { success: true }
  }

  async findUserByUsername(username: string): Promise<SudorouterUserAccount | null> {
    const user = [...this.users.values()].find(item => item.username === username)
    return user ? { externalUserId: String(user.id), username, quotaUnits: user.quota, usedQuotaUnits: user.used } : null
  }

  async createUser(input: { username: string }): Promise<SudorouterUserAccount> {
    const user = { id: this.nextUser++, username: input.username, quota: this.quotaForNewUser, used: 0, enabled: true }
    this.users.set(user.id, user)
    return { externalUserId: String(user.id), username: user.username, quotaUnits: user.quota, usedQuotaUnits: 0 }
  }

  async createToken(input: { externalUserId: string; name: string }): Promise<string> {
    const token = { id: this.nextToken++, userId: Number(input.externalUserId), key: `key${this.nextToken}x${Math.random().toString(36).slice(2, 12)}`, name: input.name, enabled: true }
    this.tokens.push(token)
    return token.key
  }

  async listTokens(externalUserId: string): Promise<SudorouterTokenSummary[]> {
    return this.tokens.filter(token => token.userId === Number(externalUserId))
      .map(token => ({ id: token.id, name: token.name, enabled: token.enabled, maskedKey: `${token.key.slice(0, 4)}**********${token.key.slice(-4)}` }))
  }

  async setTokenEnabled(tokenId: number, enabled: boolean): Promise<void> {
    const token = this.tokens.find(item => item.id === tokenId)
    if (!token) throw new Error('token not found')
    token.enabled = enabled
  }

  async setUserEnabled(externalUserId: string, enabled: boolean): Promise<void> {
    const user = this.users.get(Number(externalUserId))
    if (!user) throw new Error('user not found')
    user.enabled = enabled
  }

  async listUsageLogs(input: { externalUserId: string; fromSeconds: number; toSeconds: number }): Promise<{ list: SudorouterUsageLog[]; total: number }> {
    const list = this.logs.filter(log => log.userId === Number(input.externalUserId)
      && log.createdAtSeconds >= input.fromSeconds && log.createdAtSeconds <= input.toSeconds)
    return { list, total: list.length }
  }

  /** Whether a model call with this key would be accepted. */
  accepts(key: string): boolean {
    const raw = key.startsWith('sk-') ? key.slice(3) : key
    const token = this.tokens.find(item => item.key === raw)
    return Boolean(token?.enabled && this.users.get(token.userId)?.enabled)
  }

  /** A model call billed to the key's user. */
  consume(key: string, quota: number, model = 'gpt-5.4'): void {
    const raw = key.startsWith('sk-') ? key.slice(3) : key
    const token = this.tokens.find(item => item.key === raw)
    if (!token || !this.accepts(key)) throw new Error('rejected')
    const user = this.users.get(token.userId)!
    user.quota -= quota
    user.used += quota
    this.logs.push({ id: String(this.logs.length + 1), userId: user.id, createdAtSeconds: Math.floor(Date.now() / 1000),
      type: 'consume', model, costQuotaUnits: quota, inputTokens: 10, outputTokens: 5 })
  }

  /** `GET {modelServiceUrl}/models` as seen with a customer's key. */
  readonly fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const header = new Headers(init?.headers).get('Authorization') ?? ''
    if (!url.endsWith('/models')) return new Response('not found', { status: 404 })
    if (!this.accepts(header.replace(/^Bearer /, ''))) return new Response('{}', { status: 401 })
    return Response.json({ data: [{ id: 'gpt-5.4' }, { id: 'gpt-5.4-mini' }, { id: 'text-embedding-3-small' }] })
  }
}
