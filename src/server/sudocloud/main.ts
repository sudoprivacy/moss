import { parseArgs } from 'node:util'
import { SudorouterAdapter } from '../billing/sudorouterAdapter.js'
import { loadSudocloudConfig } from './config.js'
import { MigrationError, migrateMoss, mossAdminKeySource } from './migrateMoss.js'
import { startSudocloudServer } from './server.js'

const USAGE = `Usage:
  sudocloud                      start the server
  sudocloud migrate-moss --moss-db <path/to/moss.db> [--moss-url <url>] [--dry-run]
      One-time import of a moss deployment. Safe to re-run: the database is copied only
      once, and only keys SudoCloud does not hold yet are fetched (via the moss admin API,
      credentials in MOSS_ADMIN_USERNAME / MOSS_ADMIN_PASSWORD). Stop the moss server before
      the first run so the database copy is current.`

async function serve(): Promise<void> {
  const config = loadSudocloudConfig()
  if (config.configPath) process.stderr.write(`[SudoCloud] configuration: ${config.configPath}\n`)
  const running = await startSudocloudServer(config)
  const shutdown = async () => {
    await running.stop()
    process.exit(0)
  }
  process.once('SIGINT', () => void shutdown())
  process.once('SIGTERM', () => void shutdown())
}

async function migrate(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { 'moss-db': { type: 'string' }, 'moss-url': { type: 'string' }, 'dry-run': { type: 'boolean' } },
    strict: true,
  })
  if (!values['moss-db']) {
    process.stderr.write(`${USAGE}\n`)
    return 2
  }
  const config = loadSudocloudConfig()
  if (!config.sudorouter.baseUrl || !config.sudorouterApiToken) throw new Error('需要 SudoRouter 管理地址和 SUDOROUTER_API_TOKEN 来核对 Key')
  const username = process.env.MOSS_ADMIN_USERNAME?.trim() ?? ''
  const password = process.env.MOSS_ADMIN_PASSWORD ?? ''
  const keys = values['moss-url'] && username && password
    ? mossAdminKeySource({ baseUrl: values['moss-url'], username, password })
    : null
  if (!keys) process.stderr.write('未提供 --moss-url 和 MOSS_ADMIN_USERNAME / MOSS_ADMIN_PASSWORD：只迁移数据库，Key 留待下次运行补齐\n')
  const report = await migrateMoss({
    mossDatabase: values['moss-db'],
    targetDatabase: config.databasePath,
    secretKey: config.secretKey,
    router: new SudorouterAdapter({
      baseUrl: config.sudorouter.baseUrl, apiToken: config.sudorouterApiToken,
      adminUserId: config.sudorouter.adminUserId, timeoutMs: config.sudorouter.timeoutMs,
    }),
    keys,
    dryRun: values['dry-run'],
    log: line => process.stderr.write(`[migrate] ${line}\n`),
  })
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  return report.keys.failed.length ? 1 : 0
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2)
  if (!command) return serve()
  if (command === 'migrate-moss') {
    process.exitCode = await migrate(rest)
    return
  }
  process.stderr.write(`${USAGE}\n`)
  process.exitCode = 2
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof MigrationError ? '迁移中止：' : ''}${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
