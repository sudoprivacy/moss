import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { DbDriver } from '../db/driver.js'

export const SECRET_VAULT_DDL = `
CREATE TABLE IF NOT EXISTS sudocloud_secrets (
  namespace TEXT NOT NULL,
  secret_key TEXT NOT NULL,
  subject TEXT NOT NULL,
  nonce TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (namespace, secret_key)
)`

/**
 * Secrets at rest (customers' SudoRouter keys) encrypted with AES-256-GCM.
 * The namespace, key and subject are bound as associated data, so a row cannot
 * be copied to another customer and still decrypt.
 */
export class SecretVault {
  constructor(private readonly driver: DbDriver, private readonly masterKey: Buffer) {
    if (masterKey.length !== 32) throw new Error('Secret vault key must be 32 bytes')
  }

  async initialize(): Promise<void> {
    await this.driver.exec(SECRET_VAULT_DDL)
  }

  async putSecret(namespace: string, key: string, value: string, subject = ''): Promise<void> {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.masterKey, nonce)
    cipher.setAAD(aad(namespace, key, subject))
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()])
    await this.driver.run(`
      INSERT INTO sudocloud_secrets (namespace, secret_key, subject, nonce, ciphertext, version, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT (namespace, secret_key) DO UPDATE SET
        subject = excluded.subject, nonce = excluded.nonce, ciphertext = excluded.ciphertext,
        version = sudocloud_secrets.version + 1, updated_at = excluded.updated_at`, [
      namespace, key, subject, nonce.toString('base64'), ciphertext.toString('base64'), Date.now(),
    ])
  }

  async getSecret(namespace: string, key: string, subject = ''): Promise<{ value: string | null; status: string; version: number } | null> {
    const row = await this.driver.get<{ subject: string; nonce: string; ciphertext: string; version: number | string }>(
      'SELECT subject, nonce, ciphertext, version FROM sudocloud_secrets WHERE namespace = ? AND secret_key = ?',
      [namespace, key],
    )
    if (!row) return null
    if (subject && row.subject !== subject) return null
    const data = Buffer.from(row.ciphertext, 'base64')
    const decipher = createDecipheriv('aes-256-gcm', this.masterKey, Buffer.from(row.nonce, 'base64'))
    decipher.setAAD(aad(namespace, key, row.subject))
    decipher.setAuthTag(data.subarray(data.length - 16))
    const value = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8')
    return { value, status: 'enabled', version: Number(row.version) }
  }
}

function aad(namespace: string, key: string, subject: string): Buffer {
  return Buffer.from(JSON.stringify([namespace, key, subject]), 'utf8')
}
