import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  cliExec,
  MausBotClient,
  parseJsonDocument,
  pickBotReplies,
  resolveChiefOfStaff
} from '../src/worker/agents/mausbot.ts'
import { ThreadMap, ThreadMapError, ThreadMapLockedError } from '../src/worker/session/threadMap.ts'
import { ConfigError, loadConfig, parseConfig, readCredentials } from '../src/worker/config.ts'
import { BOT_ID, createFakeMausbot, sentDoc, waitDoc } from './helpers/fakeMausbot.ts'

const T0 = 1_800_000_000_000

function argValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : undefined
}

describe('MausBot CLI adapter', () => {
  it('starts a new conversation, waits, and returns only the bot’s own new replies', async () => {
    const fake = await createFakeMausbot({
      send: [{ exit: 0, stdout: sentDoc('th-new', T0) }],
      wait: [
        {
          exit: 0,
          stdout: waitDoc('th-new', [
            { id: 'old', at: T0 - 5, role: 'bot', kind: 'text', text: 'earlier reply' },
            { id: 'u1', at: T0, role: 'user', kind: 'text', text: 'hello' },
            { id: 'act', at: T0 + 1, role: 'bot', kind: 'activity', tool: { name: 'x' } },
            { id: 'peer', at: T0 + 2, role: 'bot', kind: 'text', text: 'peer', from: { botId: 'other' } },
            { id: 'r1', at: T0 + 3, role: 'bot', kind: 'text', text: '你好，我是幕僚长' }
          ])
        }
      ]
    })
    const client = new MausBotClient({ exec: cliExec(fake.binaryPath), bot: 'MausBot', waitTimeout: '10m' })
    const seen: string[] = []
    const res = await client.ask({ text: '--帮我看看\n第二行', sendId: 'feishu-om_1', onThread: (id) => void seen.push(id) })

    assert.deepEqual(res, {
      kind: 'replied',
      threadId: 'th-new',
      replies: [{ id: 'r1', at: T0 + 3, text: '你好，我是幕僚长' }]
    })
    assert.deepEqual(seen, ['th-new'])
    const calls = await fake.calls()
    assert.equal(calls.length, 2)
    const [send, wait] = calls
    assert.deepEqual(send!.args.slice(0, 3), ['send', 'MausBot', '-'])
    assert.equal(argValue(send!.args, '--task'), 'new')
    assert.equal(argValue(send!.args, '--send-id'), 'feishu-om_1')
    assert.ok(send!.args.includes('--json'))
    assert.equal(send!.stdin, '--帮我看看\n第二行')
    assert.equal(wait!.args[0], 'wait')
    assert.equal(argValue(wait!.args, '--thread'), 'th-new')
    assert.equal(argValue(wait!.args, '--on-input'), 'exit')
    assert.equal(argValue(wait!.args, '--timeout'), '10m')
    assert.equal(argValue(wait!.args, '--since'), String(T0))
  })

  it('continues an existing conversation with --task <id>', async () => {
    const fake = await createFakeMausbot({
      send: [{ exit: 0, stdout: sentDoc('th-1', T0) }],
      wait: [{ exit: 0, stdout: waitDoc('th-1', [{ id: 'r', at: T0 + 1, role: 'bot', kind: 'text', text: 'ok' }]) }]
    })
    const client = new MausBotClient({ exec: cliExec(fake.binaryPath), bot: BOT_ID })
    const res = await client.ask({ text: 'more', threadId: 'th-1', sendId: 's2' })
    assert.equal(res.kind, 'replied')
    const [send] = await fake.calls()
    assert.equal(argValue(send!.args, '--task'), 'th-1')
  })

  it('reports exit code 3 from wait as needs-approval', async () => {
    const fake = await createFakeMausbot({
      send: [{ exit: 0, stdout: sentDoc('th-2', T0) }],
      wait: [{ exit: 3, stdout: { status: 'settled', state: 'needs-input' } }]
    })
    const client = new MausBotClient({ exec: cliExec(fake.binaryPath), bot: BOT_ID })
    assert.deepEqual(await client.ask({ text: 'x', sendId: 's3' }), { kind: 'needs-approval', threadId: 'th-2' })
  })

  it('reports a failed send with its exit code and does not wait', async () => {
    const fake = await createFakeMausbot({ send: [{ exit: 4, stderr: 'Sign in first: openmausbot login' }] })
    const client = new MausBotClient({ exec: cliExec(fake.binaryPath), bot: BOT_ID })
    const res = await client.ask({ text: 'x', sendId: 's4' })
    assert.equal(res.kind, 'failed')
    assert.equal(res.kind === 'failed' && res.stage, 'send')
    assert.equal(res.kind === 'failed' && res.exitCode, 4)
    assert.equal((await fake.calls()).length, 1)
  })

  it('falls back to `messages` when wait returned no new reply', async () => {
    const fake = await createFakeMausbot({
      send: [{ exit: 0, stdout: sentDoc('th-3', T0) }],
      wait: [{ exit: 0, stdout: waitDoc('th-3', []) }],
      messages: [
        {
          exit: 0,
          stdout: {
            bot: { id: BOT_ID, name: 'MausBot' },
            taskId: 'th-3',
            messages: [{ id: 'm', at: T0 + 9, role: 'bot', kind: 'text', text: 'late reply' }]
          }
        }
      ]
    })
    const client = new MausBotClient({ exec: cliExec(fake.binaryPath), bot: BOT_ID })
    const res = await client.ask({ text: 'x', sendId: 's5' })
    assert.deepEqual(res, { kind: 'replied', threadId: 'th-3', replies: [{ id: 'm', at: T0 + 9, text: 'late reply' }] })
    const calls = await fake.calls()
    assert.equal(calls[2]!.args[0], 'messages')
    assert.equal(argValue(calls[2]!.args, '--thread'), 'th-3')
  })

  it('finds the Chief of Staff from `bots --json`', async () => {
    const fake = await createFakeMausbot({
      bots: [
        {
          exit: 0,
          stdout: {
            bots: [
              { id: 'a', name: 'Dev', chiefOfStaff: false },
              { id: BOT_ID, name: 'MausBot', chiefOfStaff: true }
            ]
          }
        }
      ]
    })
    assert.deepEqual(await resolveChiefOfStaff(cliExec(fake.binaryPath)), { id: BOT_ID, name: 'MausBot' })
  })

  it('turns a missing CLI into a failed send with an actionable hint', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'no-cli-'))
    const missing = path.join(dir, 'openmausbot')
    const client = new MausBotClient({ exec: cliExec(missing), bot: 'MausBot' })
    const outcome = await client.ask({ text: 'hi', sendId: 'feishu-om_x' })
    assert.equal(outcome.kind, 'failed')
    assert.ok(outcome.kind === 'failed')
    assert.equal(outcome.stage, 'send')
    assert.equal(outcome.exitCode, null)
    assert.equal(outcome.startError, 'ENOENT')
    assert.match(outcome.detail, /not found/)
    assert.match(outcome.detail, /openmausbotPath/)
    await assert.rejects(resolveChiefOfStaff(cliExec(missing)), /not found/)
  })

  it('turns a non-executable CLI into a failed result at the stage it hit', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'noexec-cli-'))
    const notExecutable = path.join(dir, 'openmausbot')
    await writeFile(notExecutable, '#!/bin/sh\nexit 0\n', 'utf8')
    await chmod(notExecutable, 0o644)
    const client = new MausBotClient({ exec: cliExec(notExecutable), bot: 'MausBot' })
    const outcome = await client.ask({ text: 'hi', threadId: 'th-1', sendId: 'feishu-om_y' })
    assert.ok(outcome.kind === 'failed')
    assert.equal(outcome.stage, 'send')
    assert.equal(outcome.threadId, 'th-1')
    assert.equal(outcome.startError, 'EACCES')
    assert.match(outcome.detail, /not executable/)

    // A start failure after send is reported at that stage.
    const fake = await createFakeMausbot({ send: [{ exit: 0, stdout: sentDoc('th-2', T0) }] })
    const runFake = cliExec(fake.binaryPath)
    const runBroken = cliExec(notExecutable)
    const mixed = new MausBotClient({
      exec: (args, stdin) => (args[0] === 'send' ? runFake(args, stdin) : runBroken(args, stdin)),
      bot: 'MausBot'
    })
    const waitFailed = await mixed.ask({ text: 'hi', sendId: 'feishu-om_z' })
    assert.ok(waitFailed.kind === 'failed')
    assert.equal(waitFailed.stage, 'wait')
    assert.equal(waitFailed.threadId, 'th-2')
    assert.equal(waitFailed.startError, 'EACCES')
  })

  it('parses the final JSON document even after stray lines', () => {
    assert.deepEqual(parseJsonDocument('progress\n{\n  "a": 1\n}\n'), { a: 1 })
    assert.equal(parseJsonDocument('not json'), undefined)
    assert.deepEqual(pickBotReplies(null, 0), [])
  })
})

describe('ThreadMap', () => {
  it('persists topic → conversation links across restarts in a private file', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'threadmap-'))
    const file = path.join(dir, 'nested', 'threads.json')
    const first = new ThreadMap(file)
    await first.load()
    assert.equal(first.size, 0)
    await first.set('om_root_1', 'th-1', 'oc_1')
    await first.set('om_root_2', 'th-2', 'oc_1')

    await first.close()

    const second = new ThreadMap(file)
    await second.load()
    assert.equal(second.get('om_root_1')?.mausbotThreadId, 'th-1')
    assert.equal(second.get('om_root_2')?.chatId, 'oc_1')
    assert.equal(second.has('om_root_3'), false)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 1)
    await second.close()
  })

  it('allows one writer per state file and refuses a second instance', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'threadmap-lock-'))
    const file = path.join(dir, 'threads.json')
    const first = new ThreadMap(file)
    await first.load()
    await first.set('om_a', 'th-a', 'oc_1')

    const second = new ThreadMap(file)
    await assert.rejects(second.load(), ThreadMapLockedError)
    await assert.rejects(second.set('om_b', 'th-b', 'oc_1'), ThreadMapError)

    await first.set('om_c', 'th-c', 'oc_1')
    await first.close()

    await second.load()
    await second.set('om_b', 'th-b', 'oc_1')
    const links = JSON.parse(await readFile(file, 'utf8')).links
    assert.deepEqual(Object.keys(links).sort(), ['om_a', 'om_b', 'om_c'])
    await second.close()
  })

  it('takes over a lock left by a dead process, and stops writing if the lock is lost', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'threadmap-stale-'))
    const file = path.join(dir, 'threads.json')
    const dead = spawnSync(process.execPath, ['-e', '']).pid
    await writeFile(`${file}.lock`, JSON.stringify({ pid: dead, token: 'old' }), 'utf8')
    const map = new ThreadMap(file)
    await map.load()
    await map.set('om_a', 'th-a', 'oc_1')

    // Someone else (alive) now holds the lock: the old owner must not write.
    await writeFile(`${file}.lock`, JSON.stringify({ pid: process.pid, token: 'other' }), 'utf8')
    await assert.rejects(map.set('om_b', 'th-b', 'oc_1'), ThreadMapLockedError)
    assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8')).links), ['om_a'])
  })

  it('does not let a slower instance move a lock another instance just took over (review replay)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'threadmap-race-'))
    const file = path.join(dir, 'threads.json')
    const dead = spawnSync(process.execPath, ['-e', '']).pid
    await writeFile(`${file}.lock`, JSON.stringify({ pid: dead, token: 'old' }), 'utf8')

    let seenStale!: () => void
    const bSawStale = new Promise<void>((r) => (seenStale = r))
    let resume!: () => void
    const bResume = new Promise<void>((r) => (resume = r))
    const b = new ThreadMap(file, {
      onStaleLock: async () => {
        seenStale()
        await bResume
      }
    })
    const bLoad = b.load()
    await bSawStale

    // A takes over the same stale lock while B is paused after judging it stale.
    const a = new ThreadMap(file)
    await a.load()
    await a.set('om_a', 'th-a', 'oc_1')

    resume()
    await assert.rejects(bLoad, ThreadMapLockedError)
    await assert.rejects(b.set('om_b', 'th-b', 'oc_1'), ThreadMapError)

    await a.set('om_c', 'th-c', 'oc_1')
    const links = JSON.parse(await readFile(file, 'utf8')).links
    assert.deepEqual(Object.keys(links).sort(), ['om_a', 'om_c'])
    await assert.rejects(stat(`${file}.lock.takeover`), { code: 'ENOENT' })
    await a.close()
  })

  it('lets exactly one of two instances take over a stale lock at the same moment', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'threadmap-race2-'))
    const file = path.join(dir, 'threads.json')
    const dead = spawnSync(process.execPath, ['-e', '']).pid
    await writeFile(`${file}.lock`, JSON.stringify({ pid: dead, token: 'old' }), 'utf8')

    let arrived = 0
    let go!: () => void
    const barrier = new Promise<void>((r) => (go = r))
    const hook = async () => {
      if (++arrived === 2) go()
      await barrier
    }
    const maps = [new ThreadMap(file, { onStaleLock: hook }), new ThreadMap(file, { onStaleLock: hook })]
    const results = await Promise.allSettled(maps.map((m) => m.load()))
    const winners = results.flatMap((r, i) => (r.status === 'fulfilled' ? [maps[i]!] : []))
    const losers = results.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []))
    assert.equal(winners.length, 1)
    assert.equal(losers.length, 1)
    assert.ok(losers[0] instanceof ThreadMapLockedError)

    const winner = winners[0]!
    const loser = maps.find((m) => m !== winner)!
    await winner.set('om_a', 'th-a', 'oc_1')
    await assert.rejects(loser.set('om_b', 'th-b', 'oc_1'), ThreadMapError)
    await winner.set('om_c', 'th-c', 'oc_1')
    assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8')).links).sort(), ['om_a', 'om_c'])
    await winner.close()
    await assert.rejects(stat(`${file}.lock`), { code: 'ENOENT' })
  })

  it('does not remove the lock of an instance that restarted while a slower one re-checked (review replay)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'threadmap-race3-'))
    const file = path.join(dir, 'threads.json')
    const dead = spawnSync(process.execPath, ['-e', '']).pid
    await writeFile(`${file}.lock`, JSON.stringify({ pid: dead, token: 'old' }), 'utf8')

    let seenStale!: () => void
    const bSawStale = new Promise<void>((r) => (seenStale = r))
    let resumeStale!: () => void
    const bResumeStale = new Promise<void>((r) => (resumeStale = r))
    let rechecked!: () => void
    const bRechecked = new Promise<void>((r) => (rechecked = r))
    let resumeRecheck!: () => void
    const bResumeRecheck = new Promise<void>((r) => (resumeRecheck = r))
    const b = new ThreadMap(file, {
      onStaleLock: async () => {
        seenStale()
        await bResumeStale
      },
      onStaleLockRechecked: async () => {
        rechecked()
        await bResumeRecheck
      }
    })
    const bLoad = b.load()
    await bSawStale

    // A takes over the stale lock, writes, and shuts down: the lock is gone.
    const a = new ThreadMap(file)
    await a.load()
    await a.set('om_a', 'th-a', 'oc_1')
    await a.close()

    // B re-checks under the marker and finds no lock at all.
    resumeStale()
    await bRechecked

    // A restarts at once and takes the free lock before B continues.
    const a2 = new ThreadMap(file)
    await a2.load()
    await a2.set('om_b', 'th-b', 'oc_1')

    resumeRecheck()
    await assert.rejects(bLoad, ThreadMapLockedError)
    await assert.rejects(b.set('om_x', 'th-x', 'oc_1'), ThreadMapError)

    await a2.set('om_c', 'th-c', 'oc_1')
    const links = JSON.parse(await readFile(file, 'utf8')).links
    assert.deepEqual(Object.keys(links).sort(), ['om_a', 'om_b', 'om_c'])
    await assert.rejects(stat(`${file}.lock.takeover`), { code: 'ENOENT' })
    await a2.close()
    await assert.rejects(stat(`${file}.lock`), { code: 'ENOENT' })
  })

  it('refuses to start while a takeover marker is left behind, and says how to clear it', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'threadmap-marker-'))
    const file = path.join(dir, 'threads.json')
    const dead = spawnSync(process.execPath, ['-e', '']).pid
    const staleLock = JSON.stringify({ pid: dead, token: 'old' })
    await writeFile(`${file}.lock`, staleLock, 'utf8')
    await writeFile(`${file}.lock.takeover`, String(dead), 'utf8')
    await assert.rejects(new ThreadMap(file).load(), (err: unknown) => {
      assert.ok(err instanceof ThreadMapLockedError)
      assert.ok(err.message.includes(`${file}.lock.takeover`), err.message)
      return true
    })
    assert.equal(await readFile(`${file}.lock`, 'utf8'), staleLock)
  })

  it('refuses a damaged state file and leaves it untouched', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'threadmap-bad-'))
    const file = path.join(dir, 'threads.json')
    const valid = { mausbotThreadId: 'th', chatId: 'oc', createdAt: 1, updatedAt: 1 }
    const damaged = [
      '{not json',
      JSON.stringify({ version: 2, links: {} }),
      JSON.stringify({ links: {} }),
      JSON.stringify({ version: 1, links: [] }),
      JSON.stringify({ version: 1 }),
      JSON.stringify({ version: 1, links: { om_a: { ...valid, mausbotThreadId: '' } } }),
      JSON.stringify({ version: 1, links: { om_a: { ...valid, chatId: 3 } } }),
      JSON.stringify({ version: 1, links: { om_a: { ...valid, updatedAt: 'x' } } })
    ]
    for (const text of damaged) {
      await writeFile(file, text, 'utf8')
      const map = new ThreadMap(file)
      await assert.rejects(map.load(), ThreadMapError, text)
      await assert.rejects(map.set('om_new', 'th-new', 'oc'), ThreadMapError)
      assert.equal(await readFile(file, 'utf8'), text)
      // A failed load releases its lock so a fixed file can be loaded.
      await assert.rejects(stat(`${file}.lock`), { code: 'ENOENT' })
    }
  })
})

describe('Bridge config', () => {
  it('applies defaults and drops empty open_id placeholders', () => {
    const cfg = parseConfig({ allowedOpenIds: ['', ' ou_kinso ', 'ou_kinso'] }, '/etc/fb')
    assert.equal(cfg.bot, '')
    assert.deepEqual(cfg.allowedOpenIds, ['ou_kinso'])
    assert.equal(cfg.openmausbotPath, 'openmausbot')
    assert.equal(cfg.waitTimeout, '30m')
    assert.equal(cfg.domain, 'feishu')
    assert.equal(parseConfig({ stateFile: 'state/t.json' }, '/etc/fb').stateFile, '/etc/fb/state/t.json')
  })

  it('refuses credentials in the config file and bad values', () => {
    assert.throws(() => parseConfig({ appSecret: 'x' }, '/'), ConfigError)
    assert.throws(() => parseConfig({ FEISHU_APP_ID: 'x' }, '/'), ConfigError)
    assert.throws(() => parseConfig({ allowedOpenIds: 'ou_1' }, '/'), ConfigError)
    assert.throws(() => parseConfig({ domain: 'slack' }, '/'), ConfigError)
    assert.throws(() => parseConfig([], '/'), ConfigError)
  })

  it('reports invalid JSON without quoting the file content', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fbcfg-'))
    const file = path.join(dir, 'config.json')
    const fakeSecret = 'FAKE-SECRET-9f8e7d6c5b4a'
    await writeFile(file, `{"bot": "MausBot", "appSecret": "${fakeSecret}" oops}`, 'utf8')
    await assert.rejects(loadConfig(file), (err: Error) => {
      assert.ok(err instanceof ConfigError)
      assert.ok(!err.message.includes(fakeSecret))
      assert.ok(!err.message.includes('oops'))
      assert.ok(err.message.includes(file))
      assert.match(err.message, /not valid JSON/)
      return true
    })
  })

  it('reads Feishu credentials only from the environment', () => {
    assert.deepEqual(readCredentials({ FEISHU_APP_ID: 'cli_a', FEISHU_APP_SECRET: 's' }), {
      appId: 'cli_a',
      appSecret: 's'
    })
    assert.throws(() => readCredentials({ FEISHU_APP_ID: 'cli_a' }), /FEISHU_APP_SECRET/)
  })
})
