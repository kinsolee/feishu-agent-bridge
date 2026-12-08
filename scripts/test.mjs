import * as esbuild from 'esbuild'
import { mkdir, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

// Node's --experimental-strip-types resolves ESM specifiers literally, while
// the source uses extensionless imports for the esbuild bundle. Bundle each
// test entry with esbuild first so both toolchains agree on resolution.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'node_modules', '.cache', 'fab-tests')
const entries = (await readdir(path.join(root, 'test')))
  .filter((name) => name.endsWith('.test.ts'))
  .sort()
  .map((name) => path.join(root, 'test', name))

await rm(outDir, { recursive: true, force: true })
await mkdir(outDir, { recursive: true })
await esbuild.build({
  entryPoints: entries,
  outdir: outDir,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: 'inline',
  logLevel: 'silent',
  external: ['@larksuiteoapi/node-sdk', 'cross-spawn', 'which']
})

const outfiles = entries.map((entry) => path.join(outDir, `${path.basename(entry, '.ts')}.mjs`))
const result = spawnSync(process.execPath, ['--test', ...outfiles], {
  cwd: root,
  stdio: 'inherit',
  env: process.env
})
process.exit(result.status ?? 1)
