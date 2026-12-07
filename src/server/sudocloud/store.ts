import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AuthCenterDb } from '../authCenter/db.js'
import { ensureBillingSchema } from '../billing/billingSchema.js'
import { ensureClientPolicySchema } from '../configuration/clientPolicyRepository.js'
import { ensurePlatformIntegrationSettingsSchema } from '../configuration/platformIntegrationSettingsRepository.js'
import { ensureCompatibilityCoreSchema } from '../db/compatibilitySchema.js'
import { ensureIdentitySchema } from '../identity/identityRepository.js'
import { runInTransaction } from '../storage/sqliteUnitOfWork.js'

/**
 * SudoCloud's database: accounts and identities (auth center + identity
 * tables), billing, and the client-policy and integration-settings tables the
 * system configuration reads. Table names and columns are those of moss, so an
 * existing moss database opens unchanged.
 */
export interface SudocloudStore {
  auth: AuthCenterDb
  close(): void
}

export function openSudocloudStore(databasePath: string): SudocloudStore {
  mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(databasePath)
  const auth = new AuthCenterDb(db, databasePath)
  runInTransaction(db, () => {
    ensureIdentitySchema(db)
    ensureClientPolicySchema(db)
    ensurePlatformIntegrationSettingsSchema(db)
    ensureBillingSchema(db)
  })
  ensureCompatibilityCoreSchema(db)
  return {
    auth,
    close: () => db.close(),
  }
}
