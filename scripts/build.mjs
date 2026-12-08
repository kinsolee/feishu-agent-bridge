import * as esbuild from 'esbuild'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outfile = path.join(root, 'dist', 'feishu-bridge.mjs')

// Dependencies stay in node_modules; the bundle only joins the bridge's own sources.
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'worker', 'main.ts')],
  outfile,
  bundle: true,
  packages: 'external',
  platform: 'node',
  format: 'esm',
  target: 'node22',
  logLevel: 'warning'
})
console.error(`[build] ${path.relative(root, outfile)}`)
