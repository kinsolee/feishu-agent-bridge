import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { loadConfig } from '../src/worker/config.ts'

const root = process.cwd()
const script = path.join(root, 'examples', 'start-with-op.sh')

const OP_ENV = 'FEISHU_APP_ID=op://<Vault>/<item>/<field>\nFEISHU_APP_SECRET=op://<Vault>/<item>/<field>\n'

/** The README text from a heading up to the next heading of the same level. */
function readmeSection(readme: string, heading: string) {
  const start = readme.indexOf(`\n${heading}`)
  assert.ok(start >= 0, heading)
  const end = readme.indexOf('\n## ', start + heading.length + 1)
  return readme.slice(start, end < 0 ? undefined : end)
}

function codeBlocks(text: string, lang: string) {
  return [...text.matchAll(new RegExp('```' + lang + '\\n([\\s\\S]*?)```', 'g'))].map((m) => m[1] ?? '')
}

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

  it('the start script refuses to run without a credential source, names both, and never calls op', async () => {
    assert.equal(spawnSync('sh', ['-n', script]).status, 0)
    const op = await fakeOp()
    const run = spawnSync('sh', [script], { env: op.env({}), encoding: 'utf8' })
    assert.equal(run.status, 1)
    assert.match(run.stderr, /FEISHU_BRIDGE_OP_ENVIRONMENT/)
    assert.match(run.stderr, /FEISHU_BRIDGE_OP_ENV_FILE/)
    assert.equal(await op.call(), null)
  })

  it('the start script refuses to pick between the Environment and the env file when both are set', async () => {
    const repo = await scratchRepo()
    const op = await fakeOp()
    const envFile = path.join(op.dir, 'op.env')
    await writeFile(envFile, OP_ENV, 'utf8')
    const run = spawnSync('sh', [path.join(repo, 'examples', 'start-with-op.sh')], {
      env: op.env({ FEISHU_BRIDGE_OP_ENVIRONMENT: 'env-123', FEISHU_BRIDGE_OP_ENV_FILE: envFile }),
      encoding: 'utf8'
    })
    assert.equal(run.status, 1)
    assert.match(run.stderr, /Both FEISHU_BRIDGE_OP_ENVIRONMENT and FEISHU_BRIDGE_OP_ENV_FILE are set/)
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

  it('the start script hands an op:// env file to op run --env-file with the service account token file', async () => {
    const repo = await scratchRepo()
    const op = await fakeOp()
    const tokenFile = path.join(op.dir, 'op-token')
    await writeFile(tokenFile, 'token-from-file', { mode: 0o600 })
    const envFile = path.join(op.dir, 'with space', 'op.env')
    await mkdir(path.dirname(envFile))
    await writeFile(envFile, OP_ENV, { mode: 0o600 })
    const run = spawnSync('sh', [path.join(repo, 'examples', 'start-with-op.sh')], {
      env: op.env({ FEISHU_BRIDGE_OP_ENV_FILE: envFile, OP_SERVICE_ACCOUNT_TOKEN_FILE: tokenFile }),
      encoding: 'utf8'
    })
    assert.equal(run.status, 0, run.stderr)
    assert.doesNotMatch(run.stdout + run.stderr, /token-from-file/)
    assert.deepEqual(await op.call(), {
      args: ['run', '--env-file', envFile, '--', 'node', path.join(repo, 'dist', 'feishu-bridge.mjs')],
      tokenMatches: true,
      inherited: []
    })
  })

  it('the start script stops with a clear error when the env file is missing or unreadable', async () => {
    const repo = await scratchRepo()
    const op = await fakeOp()
    const missing = path.join(op.dir, 'missing.env')
    const gone = spawnSync('sh', [path.join(repo, 'examples', 'start-with-op.sh')], {
      env: op.env({ FEISHU_BRIDGE_OP_ENV_FILE: missing }),
      encoding: 'utf8'
    })
    assert.equal(gone.status, 1)
    assert.match(gone.stderr, /FEISHU_BRIDGE_OP_ENV_FILE points to .*missing\.env, which does not exist/)
    assert.equal(await op.call(), null)

    const dir = spawnSync('sh', [path.join(repo, 'examples', 'start-with-op.sh')], {
      env: op.env({ FEISHU_BRIDGE_OP_ENV_FILE: op.dir }),
      encoding: 'utf8'
    })
    assert.equal(dir.status, 1)
    assert.match(dir.stderr, /not a regular file/)
    assert.equal(await op.call(), null)

    if (process.getuid?.() === 0) return
    const locked = path.join(op.dir, 'locked.env')
    await writeFile(locked, OP_ENV, { mode: 0o000 })
    const unreadable = spawnSync('sh', [path.join(repo, 'examples', 'start-with-op.sh')], {
      env: op.env({ FEISHU_BRIDGE_OP_ENV_FILE: locked }),
      encoding: 'utf8'
    })
    assert.equal(unreadable.status, 1)
    assert.match(unreadable.stderr, /locked\.env, which this user cannot read/)
    assert.equal(await op.call(), null)
  })

  for (const usesEnvFile of [false, true]) {
    it(`the start script drops Feishu credentials inherited from the caller (${usesEnvFile ? 'env file' : 'Environment'})`, async () => {
      const repo = await scratchRepo()
      const op = await fakeOp()
      const envFile = path.join(op.dir, 'op.env')
      await writeFile(envFile, OP_ENV, 'utf8')
      const run = spawnSync('sh', [path.join(repo, 'examples', 'start-with-op.sh')], {
        env: op.env({
          ...(usesEnvFile ? { FEISHU_BRIDGE_OP_ENV_FILE: envFile } : { FEISHU_BRIDGE_OP_ENVIRONMENT: 'env-123' }),
          FEISHU_APP_ID: 'cli_stale_app',
          FEISHU_APP_SECRET: 'stale-secret'
        }),
        encoding: 'utf8'
      })
      assert.equal(run.status, 0, run.stderr)
      assert.deepEqual((await op.call())?.inherited, [])
    })
  }

  it('each README start usage runs as written', async () => {
    const section = readmeSection(await readFile(path.join(root, 'README.md'), 'utf8'), '## 启动')
    const usages = section.split(/\n### /).slice(1)
    assert.equal(usages.length, 2, section)
    const seen: string[] = []
    for (const usage of usages) {
      const commands = codeBlocks(usage, 'sh').flatMap((block) => block.split('\n')).filter((line) => line.trim())
      assert.ok(commands.some((line) => line.includes('examples/start-with-op.sh')), usage)
      const repo = await scratchRepo()
      const op = await fakeOp()
      for (const dotenv of codeBlocks(usage, 'dotenv')) {
        await mkdir(path.join(op.dir, '.feishu-bridge'), { recursive: true })
        await writeFile(path.join(op.dir, '.feishu-bridge', 'op.env'), dotenv, 'utf8')
      }
      const run = spawnSync('sh', ['-c', commands.join('\n')], { cwd: repo, env: op.env({}), encoding: 'utf8' })
      assert.equal(run.status, 0, run.stderr)
      const call = await op.call()
      assert.equal(call?.args[0], 'run')
      assert.ok(call?.args[2], 'the credential source reaches op run')
      seen.push(call?.args[1] ?? '')
    }
    assert.deepEqual(seen.sort(), ['--env-file', '--environment'])
  })

  it('the README env file example holds only placeholder op:// references for the credentials the bridge reads', async () => {
    const section = readmeSection(await readFile(path.join(root, 'README.md'), 'utf8'), '## 启动')
    const [dotenv] = codeBlocks(section, 'dotenv')
    const lines = (dotenv ?? '').split('\n').filter((line) => line.trim())
    assert.deepEqual(lines.map((line) => line.split('=')[0]), ['FEISHU_APP_ID', 'FEISHU_APP_SECRET'])
    for (const line of lines) assert.match(line, /=op:\/\/<Vault>\/<item>\/<field>$/)
  })

  it('the start script, README and launchd template name no real vault or item', async () => {
    for (const file of ['README.md', 'examples/start-with-op.sh', 'examples/feishu-bridge.plist.example']) {
      const text = await readFile(path.join(root, file), 'utf8')
      for (const ref of text.match(/op:\/\/\S+/g) ?? []) {
        assert.match(ref, /^op:\/\/(<Vault>\/<item>\/<field>)?`?$/, `${file}: ${ref}`)
      }
    }
  })

  it('the launchd template defaults to the op:// env file, only runs the start script and holds no credentials', async () => {
    const plist = await readFile(path.join(root, 'examples', 'feishu-bridge.plist.example'), 'utf8')
    assert.match(plist, /<string>__REPO_DIR__\/examples\/start-with-op\.sh<\/string>/)
    assert.match(plist, /<key>FEISHU_BRIDGE_OP_ENV_FILE<\/key>\s*<string>__HOME__\/\.feishu-bridge\/op\.env<\/string>/)
    assert.doesNotMatch(plist, /<key>FEISHU_BRIDGE_OP_ENVIRONMENT<\/key>/)
    assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/)
    assert.doesNotMatch(plist, /FEISHU_APP_(ID|SECRET)|OP_SERVICE_ACCOUNT_TOKEN<\/key>|op:\/\/\S/)
    if (process.platform === 'darwin') {
      const lint = spawnSync('plutil', ['-lint', '-'], { input: plist, encoding: 'utf8' })
      assert.equal(lint.status, 0, lint.stdout + lint.stderr)
    }
  })

  it('the README leads with the op:// env file and the start script lists it first', async () => {
    const section = readmeSection(await readFile(path.join(root, 'README.md'), 'utf8'), '## 启动')
    const [first] = section.split(/\n### /).slice(1)
    assert.match(first ?? '', /^用法一（默认）：1Password 条目的 op:\/\/ 引用/)
    assert.match(first ?? '', /FEISHU_BRIDGE_OP_ENV_FILE/)
    assert.doesNotMatch(first ?? '', /FEISHU_BRIDGE_OP_ENVIRONMENT/)
    const run = spawnSync('sh', [script], { env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8' })
    assert.ok(run.stderr.indexOf('FEISHU_BRIDGE_OP_ENV_FILE') < run.stderr.indexOf('FEISHU_BRIDGE_OP_ENVIRONMENT'), run.stderr)
  })
})
