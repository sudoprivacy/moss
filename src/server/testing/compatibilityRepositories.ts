import type { DatabaseSync } from 'node:sqlite'
import { ensureBillingSchema } from '../billing/billingSchema.js'
import { BillingRepository } from '../billing/billingRepository.js'
import { ensureCompatibilityCounterTable } from '../db/compatibilitySchema.js'
import { SqliteDriver, type DbDriver } from '../db/driver.js'
import { ensureIdentitySchema, IdentityRepository } from '../identity/identityRepository.js'
import { ensureClientPolicySchema } from '../configuration/clientPolicyRepository.js'

export function requireSqliteTestDatabase(store: { db: DatabaseSync | undefined }): DatabaseSync {
  if (!store.db) throw new Error('SQLite test database is unavailable')
  return store.db
}

export function createIdentityTestRepository(
  db: DatabaseSync,
  options: { legacyClientCronEnabled?: boolean } = {},
  driver: DbDriver = new SqliteDriver(db),
): IdentityRepository {
  ensureIdentitySchema(db, options)
  ensureClientPolicySchema(db)
  ensureCompatibilityCounterTable(db)
  return new IdentityRepository(driver)
}

export function createBillingTestRepository(
  db: DatabaseSync,
  driver: DbDriver = new SqliteDriver(db),
): BillingRepository {
  ensureBillingSchema(db)
  ensureCompatibilityCounterTable(db)
  return new BillingRepository(driver)
}
