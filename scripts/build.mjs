#!/usr/bin/env node
// Bundles the SudoCloud server into dist/sudocloud.mjs (Node >= 22, node:sqlite).
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
await build({
  entryPoints: ['src/server/sudocloud/main.ts'],
  outfile: 'dist/sudocloud.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  packages: 'external',
  define: { 'process.env.SUDOCLOUD_VERSION': JSON.stringify(pkg.version) },
  banner: { js: '// SudoCloud server bundle' },
  logLevel: 'info',
})
