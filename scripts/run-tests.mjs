#!/usr/bin/env node
// Runs every *.node-test.ts under src/ with Node's test runner (node:sqlite needs Node, not Bun).
import { readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = new URL('..', import.meta.url).pathname
const files = []
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path)
    else if (entry.name.endsWith('.node-test.ts')) files.push(relative(root, path))
  }
}
walk(join(root, 'src'))
files.sort()
const filter = process.argv.slice(2)
const selected = filter.length ? files.filter(file => filter.some(part => file.includes(part))) : files
if (selected.length === 0) {
  console.error('No test files matched')
  process.exit(1)
}
const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...selected], { cwd: root, stdio: 'inherit' })
process.exit(result.status ?? 1)
