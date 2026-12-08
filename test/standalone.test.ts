import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import type { BridgeConfig } from '../src/worker/config.ts'
import { FeishuConnection } from '../src/worker/feishu/connection.ts'
import { startBridge, type RunningBridge } from '../src/worker/service.ts'
import { LogStore } from '../src/worker/store/logStore.ts'
import { APP_ID, BOT_OPEN_ID, FAKE_SECRET, createFakeHttp, createFakeWsFactory, textMessage } from './helpers/fakeFeishu.ts'
import { BOT_ID, createFakeMausbot, sentDoc, waitDoc, type FakeMausbot, type FakeScript } from './helpers/fakeMausbot.ts'

const KINSO = 'ou_kinso'
const OUTSIDER = 'ou_outsider'
const T0 = 1_765_000_000_000
const env = { FEISHU_APP_ID: APP_ID, FEISHU_APP_SECRET: FAKE_SECRET }

const BOTS = { exit: 0, stdout: { bots: [{ id: BOT_ID, name: '幕僚长', chiefOfStaff: true }] } }

function botText(id: string, at: number, text: string) {
  return { id, at, role: 'bot', kind: 'text', text, from: { botId: BOT_ID } }
}

async function until(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

/** The real service over a fake Feishu socket, fake REST and a fake openmausbot executable. */
async function harness(script: FakeScript, overrides: Partial<BridgeConfig> = {}, stateDir?: string) {
  const dir = stateDir ?? (await mkdtemp(path.join(os.tmpdir(), 'fb-standalone-')))
  const fake = await createFakeMausbot(script)
  const lines: string[] = []
  const logs = new LogStore((line) => lines.push(line))
  const ws = createFakeWsFactory()
  let replyNo = 0
  const { http, calls } = createFakeHttp((call) => {
    if (call.url.includes('tenant_access_token')) return { code: 0, tenant_access_token: 't-fake', expire: 7200 }
    if (call.url.includes('/reply')) return { code: 0, data: { message_id: `om_reply_${++replyNo}` } }
    if (call.method === 'patch') return { code: 0, data: {} }
    throw new Error(`unexpected ${call.method} ${call.url}`)
  })
  const config: BridgeConfig = {
    bot: '',
    allowedOpenIds: [KINSO],
    openmausbotPath: fake.binaryPath,
    waitTimeout: '5m',
    stateFile: path.join(dir, 'threads.json'),
    domain: 'feishu',
    ...overrides
  }
  const running = await startBridge(env, {
    logs,
    config,
    probe: async () => ({ ok: true, botOpenId: BOT_OPEN_ID }),
    createConnection: (opts) => new FeishuConnection({ ...opts, httpInstance: http, createWsClient: ws.factory })
  })
  const patches = () => calls.filter((c) => c.method === 'patch').map((c) => JSON.stringify(c.data))
  return {
    dir,
    fake,
    running,
    lines,
    calls,
    patches,
    deliver: (msg: Parameters<typeof textMessage>[0]) => ws.sockets[0]!.deliver(textMessage(msg)),
    stop: async () => {
      await running.stop()
      assert.ok(!lines.join('\n').includes(FAKE_SECRET), 'logs never contain the App Secret')
    }
  }
}

async function verbs(fake: FakeMausbot): Promise<string[]> {
  return (await fake.calls()).map((c) => c.args[0]!)
}

function taskArg(args: string[]): string | undefined {
  return args[args.indexOf('--task') + 1]
}

async function storedLinks(dir: string): Promise<Record<string, { mausbotThreadId: string }>> {
  return (JSON.parse(await readFile(path.join(dir, 'threads.json'), 'utf8')) as { links: Record<string, { mausbotThreadId: string }> }).links
}

describe('standalone service: Feishu → MausBot', () => {
  it('a new @mention opens a new MausBot conversation with the Chief of Staff and replies in the topic', async () => {
    const h = await harness({
      bots: [BOTS],
      send: [{ exit: 0, stdout: sentDoc('th-1', T0) }],
      wait: [{ exit: 0, stdout: waitDoc('th-1', [botText('m1', T0 + 5, '你好，我是幕僚长。')]) }]
    })
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '帮我看看今天的安排', mentionBot: true })
    await until(() => h.patches().some((p) => p.includes('你好，我是幕僚长。')), 'MausBot reply on the card')

    const calls = await h.fake.calls()
    assert.deepEqual(calls.map((c) => c.args[0]), ['bots', 'send', 'wait'])
    const send = calls[1]!
    assert.equal(send.args[1], BOT_ID)
    assert.equal(taskArg(send.args), 'new')
    assert.equal(send.args[send.args.indexOf('--send-id') + 1], 'feishu-om_1')
    assert.equal(send.stdin, '帮我看看今天的安排')
    const reply = h.calls.find((c) => c.url.includes('/om_1/reply'))
    assert.equal((reply?.data as { reply_in_thread?: boolean } | undefined)?.reply_in_thread, true)
    assert.equal((await storedLinks(h.dir)).om_1?.mausbotThreadId, 'th-1')
    await h.stop()
  })

  it('a reply in the same topic continues the same conversation, also after a restart', async () => {
    const script: FakeScript = {
      bots: [BOTS],
      send: [
        { exit: 0, stdout: sentDoc('th-1', T0) },
        { exit: 0, stdout: sentDoc('th-1', T0 + 100) }
      ],
      wait: [
        { exit: 0, stdout: waitDoc('th-1', [botText('m1', T0 + 5, '第一次回复')]) },
        { exit: 0, stdout: waitDoc('th-1', [botText('m2', T0 + 105, '第二次回复')]) }
      ]
    }
    const h = await harness(script)
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
    await until(() => h.patches().some((p) => p.includes('第一次回复')), 'first reply')

    // No @mention needed inside a topic the bridge already answers.
    await h.deliver({ messageId: 'om_2', senderOpenId: KINSO, text: '接着说', rootId: 'om_1' })
    await until(() => h.patches().some((p) => p.includes('第二次回复')), 'second reply')
    const sends = (await h.fake.calls()).filter((c) => c.args[0] === 'send')
    assert.deepEqual(sends.map((c) => taskArg(c.args)), ['new', 'th-1'])
    await h.stop()

    const again = await harness(
      { send: [{ exit: 0, stdout: sentDoc('th-1', T0 + 200) }], wait: [{ exit: 0, stdout: waitDoc('th-1', [botText('m3', T0 + 205, '重启后接上了')]) }] },
      { bot: BOT_ID },
      h.dir
    )
    await again.deliver({ messageId: 'om_3', senderOpenId: KINSO, text: '还在吗', rootId: 'om_1' })
    await until(() => again.patches().some((p) => p.includes('重启后接上了')), 'reply after restart')
    const resent = (await again.fake.calls()).filter((c) => c.args[0] === 'send')
    assert.deepEqual(resent.map((c) => taskArg(c.args)), ['th-1'])
    await again.stop()
  })

  it('ignores senders outside the allowlist, and an empty allowlist ignores everyone', async () => {
    const h = await harness({ bots: [BOTS], send: [{ exit: 0, stdout: sentDoc('th-x', T0) }] })
    await h.deliver({ messageId: 'om_out', senderOpenId: OUTSIDER, text: '你好', mentionBot: true })
    await h.deliver({ messageId: 'om_dm', senderOpenId: OUTSIDER, text: '私聊', chatType: 'p2p' })
    await new Promise((r) => setTimeout(r, 100))
    assert.deepEqual(await verbs(h.fake), ['bots'])
    assert.equal(h.calls.filter((c) => c.url.includes('/reply')).length, 0)
    await h.stop()

    const empty = await harness({ send: [{ exit: 0, stdout: sentDoc('th-x', T0) }] }, { allowedOpenIds: [], bot: BOT_ID })
    assert.match(empty.lines.join('\n'), /"allowedOpenIds" in the config is empty/)
    await empty.deliver({ messageId: 'om_k', senderOpenId: KINSO, text: '你好', mentionBot: true })
    await new Promise((r) => setTimeout(r, 100))
    assert.deepEqual(await verbs(empty.fake), [])
    assert.equal(empty.calls.filter((c) => c.url.includes('/reply')).length, 0)
    await empty.stop()
  })

  it('when MausBot waits for approval it says so and approves nothing', async () => {
    const h = await harness(
      {
        send: [{ exit: 0, stdout: sentDoc('th-1', T0) }],
        wait: [{ exit: 3, stdout: { status: 'needs-input', taskId: 'th-1' } }]
      },
      { bot: '幕僚长' }
    )
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '删掉那个分支', mentionBot: true })
    await until(() => h.patches().some((p) => p.includes('请到 MausBot 里批准')), 'approval hint')
    const calls = await h.fake.calls()
    assert.deepEqual(calls.map((c) => c.args[0]), ['send', 'wait'])
    assert.equal(calls[0]!.args[1], '幕僚长')
    assert.ok(!calls.some((c) => c.args.some((a) => /approve|allow|decide/i.test(a))), 'never answers the approval')
    assert.equal((await storedLinks(h.dir)).om_1?.mausbotThreadId, 'th-1')
    await h.stop()
  })

  it('a failing openmausbot command shows an error card with a hint', async () => {
    const h = await harness({ send: [{ exit: 1, stderr: 'Sign in first: openmausbot login' }] }, { bot: BOT_ID })
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '你好', mentionBot: true })
    await until(() => h.patches().some((p) => p.includes('调用 MausBot 命令行出错')), 'CLI error card')
    const card = h.patches().find((p) => p.includes('调用 MausBot 命令行出错'))!
    assert.match(card, /send，退出码 1/)
    assert.match(card, /openmausbot 是否已登录/)
    assert.match(h.lines.join('\n'), /openmausbot send failed \(exit 1\): Sign in first/)
    await h.stop()

    const missing = await harness({}, { bot: BOT_ID, openmausbotPath: path.join(h.dir, 'no-such-openmausbot') })
    await missing.deliver({ messageId: 'om_2', senderOpenId: KINSO, text: '你好', mentionBot: true })
    await until(() => missing.patches().some((p) => p.includes('openmausbot was not found')), 'missing CLI card')
    await missing.stop()
  })

  it('refuses to start when the default bot cannot be resolved, and releases the thread map', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fb-standalone-'))
    await assert.rejects(harness({ bots: [{ exit: 0, stdout: { bots: [] } }] }, {}, dir), /No Chief of Staff bot found/)
    const h: { running: RunningBridge } = await harness({ bots: [BOTS] }, {}, dir)
    await h.running.stop()
  })
})
