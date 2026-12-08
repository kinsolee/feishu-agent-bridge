import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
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
import { ThreadMap } from '../src/worker/session/threadMap.ts'
import { ConfigError, parseConfig, readCredentials } from '../src/worker/config.ts'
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

    const second = new ThreadMap(file)
    await second.load()
    assert.equal(second.get('om_root_1')?.mausbotThreadId, 'th-1')
    assert.equal(second.get('om_root_2')?.chatId, 'oc_1')
    assert.equal(second.has('om_root_3'), false)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 1)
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

  it('reads Feishu credentials only from the environment', () => {
    assert.deepEqual(readCredentials({ FEISHU_APP_ID: 'cli_a', FEISHU_APP_SECRET: 's' }), {
      appId: 'cli_a',
      appSecret: 's'
    })
    assert.throws(() => readCredentials({ FEISHU_APP_ID: 'cli_a' }), /FEISHU_APP_SECRET/)
  })
})
