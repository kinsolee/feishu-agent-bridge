import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { loadConfig } from '../src/worker/config.ts'

const root = process.cwd()
const script = path.join(root, 'examples', 'start-with-op.sh')

interface OpCall {
  args: string[]
  tokenMatches: boolean
  inherited: string[]
}

/** A scratch checkout holding a copy of the start script and a placeholder build. */
async function scratchRepo() {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'fb-repo-'))
  await mkdir(path.join(repo, 'examples'))
  await mkdir(path.join(repo, 'dist'))
  await copyFile(script, path.join(repo, 'examples', 'start-with-op.sh'))
  await chmod(path.join(repo, 'examples', 'start-with-op.sh'), 0o755)
  await writeFile(path.join(repo, 'dist', 'feishu-bridge.mjs'), '', 'utf8')
  return repo
}

/** A stand-in `op` that records how it was called, never the token itself. */
async function fakeOp() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fake-op-'))
  const log = path.join(dir, 'op-call.json')
  await writeFile(
    path.join(dir, 'op'),
    `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify({
  args: process.argv.slice(2),
  tokenMatches: process.env.OP_SERVICE_ACCOUNT_TOKEN === 'token-from-file',
  inherited: ['FEISHU_APP_ID', 'FEISHU_APP_SECRET'].filter((k) => k in process.env)
}))
`,
    'utf8'
  )
  await chmod(path.join(dir, 'op'), 0o755)
  return {
    dir,
    env: (extra: Record<string, string>) => ({ PATH: `${dir}:${process.env.PATH ?? ''}`, HOME: dir, ...extra }),
    call: async () => JSON.parse(await readFile(log, 'utf8').catch(() => 'null')) as OpCall | null
  }
}

describe('examples', () => {
  it('the config example loads: Chief of Staff by default and an empty allowlist placeholder', async () => {
    const config = await loadConfig(path.join(root, 'examples', 'config.example.json'))
    assert.equal(config.bot, '')
    assert.deepEqual(config.allowedOpenIds, [])
    assert.equal(config.openmausbotPath, 'openmausbot')
    assert.equal(config.stateFile, path.join(os.homedir(), '.feishu-bridge', 'threads.json'))
    assert.equal(config.domain, 'feishu')
  })

  it('the start script refuses to run without the 1Password Environment id and never calls op', async () => {
    assert.equal(spawnSync('sh', ['-n', script]).status, 0)
    const op = await fakeOp()
    const run = spawnSync('sh', [script], { env: op.env({}), encoding: 'utf8' })
    assert.equal(run.status, 1)
    assert.match(run.stderr, /FEISHU_BRIDGE_OP_ENVIRONMENT/)
    assert.equal(await op.call(), null)
  })

  it('the start script hands the built entry to op run with the Environment id and the service account token file', async () => {
    const repo = await scratchRepo()
    const op = await fakeOp()
    const tokenFile = path.join(op.dir, 'op-token')
    await writeFile(tokenFile, 'token-from-file', { mode: 0o600 })
    const run = spawnSync('sh', [path.join(repo, 'examples', 'start-with-op.sh')], {
      env: op.env({ FEISHU_BRIDGE_OP_ENVIRONMENT: 'env-123', OP_SERVICE_ACCOUNT_TOKEN_FILE: tokenFile }),
      encoding: 'utf8'
    })
    assert.equal(run.status, 0, run.stderr)
    assert.doesNotMatch(run.stdout + run.stderr, /token-from-file/)
    assert.deepEqual(await op.call(), {
      args: ['run', '--environment', 'env-123', '--', 'node', path.join(repo, 'dist', 'feishu-bridge.mjs')],
      tokenMatches: true,
      inherited: []
    })
  })

  it('the start script drops Feishu credentials inherited from the caller, so only the Environment supplies them', async () => {
    const repo = await scratchRepo()
    const op = await fakeOp()
    const run = spawnSync('sh', [path.join(repo, 'examples', 'start-with-op.sh')], {
      env: op.env({
        FEISHU_BRIDGE_OP_ENVIRONMENT: 'env-123',
        FEISHU_APP_ID: 'cli_stale_app',
        FEISHU_APP_SECRET: 'stale-secret'
      }),
      encoding: 'utf8'
    })
    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual((await op.call())?.inherited, [])
  })

  it('the README start commands run as written', async () => {
    const readme = await readFile(path.join(root, 'README.md'), 'utf8')
    const section = readme.slice(readme.indexOf('## 启动'), readme.indexOf('\n## ', readme.indexOf('## 启动') + 1))
    const commands = [...section.matchAll(/```sh\n([\s\S]*?)```/g)]
      .flatMap((m) => (m[1] ?? '').split('\n'))
      .filter((line) => line.trim() && !line.startsWith('npm '))
    assert.ok(commands.some((line) => line.includes('examples/start-with-op.sh')), section)
    const repo = await scratchRepo()
    const op = await fakeOp()
    const run = spawnSync('sh', ['-c', commands.join('\n')], { cwd: repo, env: op.env({}), encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    const call = await op.call()
    assert.equal(call?.args[0], 'run')
    assert.equal(call?.args[1], '--environment')
    assert.ok(call?.args[2], 'the Environment id reaches op run')
  })

  it('the launchd template only runs the start script and holds no credentials', async () => {
    const plist = await readFile(path.join(root, 'examples', 'feishu-bridge.plist.example'), 'utf8')
    assert.match(plist, /<string>__REPO_DIR__\/examples\/start-with-op\.sh<\/string>/)
    assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/)
    assert.doesNotMatch(plist, /FEISHU_APP_(ID|SECRET)|OP_SERVICE_ACCOUNT_TOKEN<\/key>/)
  })
})
