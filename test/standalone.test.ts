import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import type { BridgeConfig } from '../src/worker/config.ts'
import { FeishuConnection } from '../src/worker/feishu/connection.ts'
import { runService, startBridge, type ProcessIo, type RunningBridge, type StartDeps } from '../src/worker/service.ts'
import type { ThreadMapOptions } from '../src/worker/session/threadMap.ts'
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

interface FixtureOptions {
  holdCardUpdates?: boolean
  holdQueuedNotice?: boolean
  /** The first "处理中" card never comes back, or Feishu answers it with HTTP 502. */
  replyCard?: 'hold' | 'fail'
  /** Updating a card fails with HTTP 502. */
  failCardUpdates?: boolean
  /** Plain (text and post) replies fail with HTTP 502; read on every call, so a test can switch it off. */
  failPlainReplies?: boolean
  /** Text replies go through but Feishu returns no thread_id for them. */
  textReplyNoThread?: boolean
  threadMapOptions?: ThreadMapOptions
}

const isCard = (call: { data?: unknown }) => (call.data as { msg_type?: string } | undefined)?.msg_type === 'interactive'
const isText = (call: { data?: unknown }) => (call.data as { msg_type?: string } | undefined)?.msg_type === 'text'
const isPlain = (call: { data?: unknown }) => isText(call) || (call.data as { msg_type?: string } | undefined)?.msg_type === 'post'

/** Fake Feishu socket, fake REST and a fake openmausbot executable, plus the deps to start the real service on them. */
async function fixture(
  script: FakeScript,
  overrides: Partial<BridgeConfig> = {},
  stateDir?: string,
  options: FixtureOptions = {}
) {
  const dir = stateDir ?? (await mkdtemp(path.join(os.tmpdir(), 'fb-standalone-')))
  let releaseCardUpdates = () => {}
  const cardUpdatesHeld = new Promise<void>((resolve) => (releaseCardUpdates = resolve))
  let releaseQueuedNotice = () => {}
  const queuedNoticeHeld = new Promise<void>((resolve) => (releaseQueuedNotice = resolve))
  const fake = await createFakeMausbot(script)
  const lines: string[] = []
  const logs = new LogStore((line) => lines.push(line))
  const ws = createFakeWsFactory()
  let replyNo = 0
  // Feishu puts a reply_in_thread answer into the replied-to message's thread, or opens one.
  const threadOf = new Map<string, string>()
  const { http, calls } = createFakeHttp((call) => {
    if (call.url.includes('tenant_access_token')) return { code: 0, tenant_access_token: 't-fake', expire: 7200 }
    if (call.url.includes('/reply')) {
      const target = /messages\/([^/]+)\/reply/.exec(call.url)?.[1] ?? ''
      const inThread = (call.data as { reply_in_thread?: boolean } | undefined)?.reply_in_thread
      const thread = inThread ? (threadOf.get(target) ?? `omt_${target}`) : undefined
      const withThread = thread && !(isText(call) && options.textReplyNoThread)
      const answer = { code: 0, data: { message_id: `om_reply_${++replyNo}`, ...(withThread ? { thread_id: thread } : {}) } }
      if (options.holdQueuedNotice && JSON.stringify(call.data).includes('已排队')) return queuedNoticeHeld.then(() => answer)
      if (isCard(call) && options.replyCard === 'hold') return new Promise(() => {})
      if (isCard(call) && options.replyCard === 'fail') throw new Error('Request failed with status code 502')
      if (isPlain(call) && options.failPlainReplies) throw new Error('Request failed with status code 502')
      return answer
    }
    if (call.method === 'patch') {
      if (options.failCardUpdates) throw new Error('Request failed with status code 502')
      return options.holdCardUpdates ? cardUpdatesHeld.then(() => ({ code: 0, data: {} })) : { code: 0, data: {} }
    }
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
  const deps: StartDeps = {
    logs,
    config,
    probe: async () => ({ ok: true, botOpenId: BOT_OPEN_ID }),
    createConnection: (opts) => new FeishuConnection({ ...opts, httpInstance: http, createWsClient: ws.factory }),
    ...(options.threadMapOptions ? { threadMapOptions: options.threadMapOptions } : {})
  }
  const patches = () => calls.filter((c) => c.method === 'patch').map((c) => JSON.stringify(c.data))
  return {
    dir,
    fake,
    deps,
    lines,
    calls,
    patches,
    releaseCardUpdates,
    releaseQueuedNotice,
    deliver: (msg: Parameters<typeof textMessage>[0]) => {
      if (msg.threadId) threadOf.set(msg.messageId, msg.threadId)
      return ws.sockets[0]!.deliver(textMessage(msg))
    },
    replies: () => calls.filter((c) => c.url.includes('/reply'))
  }
}

/** The real service started on a fixture. */
async function harness(
  script: FakeScript,
  overrides: Partial<BridgeConfig> = {},
  stateDir?: string,
  options: FixtureOptions = {}
) {
  const f = await fixture(script, overrides, stateDir, options)
  const running = await startBridge(env, f.deps)
  return {
    ...f,
    running,
    stop: async () => {
      await running.stop()
      assert.ok(!f.lines.join('\n').includes(FAKE_SECRET), 'logs never contain the App Secret')
    }
  }
}

async function verbs(fake: FakeMausbot): Promise<string[]> {
  return (await fake.calls()).map((c) => c.args[0]!)
}

function taskArg(args: string[]): string | undefined {
  return args[args.indexOf('--task') + 1]
}

async function sendTasks(fake: FakeMausbot): Promise<Array<string | undefined>> {
  return (await fake.calls()).filter((c) => c.args[0] === 'send').map((c) => taskArg(c.args))
}

async function storedLinks(dir: string): Promise<Record<string, { mausbotThreadId: string }>> {
  return (JSON.parse(await readFile(path.join(dir, 'threads.json'), 'utf8')) as { links: Record<string, { mausbotThreadId: string }> }).links
}

async function stateFile(dir: string): Promise<{ links: Record<string, unknown>; pending?: Record<string, unknown> } | undefined> {
  try {
    return JSON.parse(await readFile(path.join(dir, 'threads.json'), 'utf8'))
  } catch {
    return undefined
  }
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
    assert.deepEqual(Object.keys(await storedLinks(h.dir)), ['omt_om_1'])
    assert.equal((await storedLinks(h.dir)).omt_om_1?.mausbotThreadId, 'th-1')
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
    await h.deliver({ messageId: 'om_2', senderOpenId: KINSO, text: '接着说', rootId: 'om_1', threadId: 'omt_om_1' })
    await until(() => h.patches().some((p) => p.includes('第二次回复')), 'second reply')
    const sends = (await h.fake.calls()).filter((c) => c.args[0] === 'send')
    assert.deepEqual(sends.map((c) => taskArg(c.args)), ['new', 'th-1'])
    await h.stop()

    const again = await harness(
      { send: [{ exit: 0, stdout: sentDoc('th-1', T0 + 200) }], wait: [{ exit: 0, stdout: waitDoc('th-1', [botText('m3', T0 + 205, '重启后接上了')]) }] },
      { bot: BOT_ID },
      h.dir
    )
    await again.deliver({ messageId: 'om_3', senderOpenId: KINSO, text: '还在吗', rootId: 'om_1', threadId: 'omt_om_1' })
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
    assert.equal((await storedLinks(h.dir)).omt_om_1?.mausbotThreadId, 'th-1')
    await h.stop()
  })

  it('a failing openmausbot command shows an error card with a hint', async () => {
    const h = await harness({ send: [{ exit: 1, stderr: 'Sign in first: openmausbot login' }] }, { bot: BOT_ID })
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '你好', mentionBot: true })
    await until(() => h.patches().some((p) => p.includes('调用 MausBot 命令行出错')), 'CLI error card')
    const card = h.patches().find((p) => p.includes('调用 MausBot 命令行出错'))!
    assert.match(card, /send，退出码 1/)
    assert.match(card, /openmausbot 是否已登录/)
    await h.stop()

    const missing = await harness({}, { bot: BOT_ID, openmausbotPath: path.join(h.dir, 'no-such-openmausbot') })
    await missing.deliver({ messageId: 'om_2', senderOpenId: KINSO, text: '你好', mentionBot: true })
    await until(() => missing.patches().some((p) => p.includes('openmausbot was not found')), 'missing CLI card')
    await missing.stop()
  })

  it('keys a topic by its Feishu thread_id, not root_id (review replay)', async () => {
    const h = await harness(
      {
        send: [
          { exit: 0, stdout: sentDoc('th-1', T0) },
          { exit: 0, stdout: sentDoc('th-1', T0 + 100) },
          { exit: 0, stdout: sentDoc('th-2', T0 + 200) }
        ],
        wait: [
          { exit: 0, stdout: waitDoc('th-1', [botText('m1', T0 + 5, '第一次回复')]) },
          { exit: 0, stdout: waitDoc('th-1', [botText('m2', T0 + 105, '同一话题的回复')]) },
          { exit: 0, stdout: waitDoc('th-2', [botText('m3', T0 + 205, '新对话的回复')]) }
        ]
      },
      { bot: BOT_ID }
    )
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
    await until(() => h.patches().some((p) => p.includes('第一次回复')), 'first reply')
    assert.deepEqual(Object.keys(await storedLinks(h.dir)), ['omt_om_1'], 'saved under the thread the reply opened')

    // Same thread, different root_id, no @mention: still the same conversation.
    await h.deliver({ messageId: 'om_2', senderOpenId: KINSO, text: '追问', rootId: 'om_other', threadId: 'omt_om_1' })
    await until(() => h.patches().some((p) => p.includes('同一话题的回复')), 'reply in the same thread')

    // A quote reply in the plain group (root_id, no thread_id) is not part of that topic.
    await h.deliver({ messageId: 'om_3', senderOpenId: KINSO, text: '另一件事', rootId: 'om_1', mentionBot: true })
    await until(() => h.patches().some((p) => p.includes('新对话的回复')), 'reply to the quote')
    assert.deepEqual(await sendTasks(h.fake), ['new', 'th-1', 'new'])
    await h.stop()
  })

  it('a follow-up sent while the first message is still opening its conversation is queued, then continues it', async () => {
    const h = await harness(
      {
        send: [
          { exit: 0, stdout: sentDoc('th-1', T0), delayMs: 800 },
          { exit: 0, stdout: sentDoc('th-1', T0 + 100) }
        ],
        wait: [
          { exit: 0, stdout: waitDoc('th-1', [botText('m1', T0 + 5, '第一次回复')]) },
          { exit: 0, stdout: waitDoc('th-1', [botText('m2', T0 + 105, '排队的追问也答了')]) }
        ]
      },
      { bot: BOT_ID }
    )
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
    await until(() => h.replies().some((c) => c.url.includes('/om_1/reply')), 'processing card')
    assert.deepEqual(await sendTasks(h.fake), [], 'the conversation is not open yet')

    await h.deliver({ messageId: 'om_2', senderOpenId: KINSO, text: '再补一句', rootId: 'om_1', threadId: 'omt_om_1' })
    await until(() => h.patches().some((p) => p.includes('排队的追问也答了')), 'queued follow-up answered')
    assert.deepEqual(await sendTasks(h.fake), ['new', 'th-1'])
    const sends = (await h.fake.calls()).filter((c) => c.args[0] === 'send')
    assert.deepEqual(sends.map((c) => c.stdin), ['第一句', '再补一句'])
    const queuedNote = h.replies().find((c) => c.url.includes('/om_2/reply') && JSON.stringify(c.data).includes('排队'))
    assert.ok(queuedNote, 'the sender is told the follow-up is queued')
    await h.stop()
  })

  it('when the topic link cannot be saved it says so and opens no second conversation until it is saved', async () => {
    const h = await harness(
      {
        send: [
          { exit: 0, stdout: sentDoc('th-1', T0), delayMs: 800 },
          { exit: 0, stdout: sentDoc('th-1', T0 + 100) }
        ],
        wait: [
          { exit: 0, stdout: waitDoc('th-1', [botText('m1', T0 + 5, '第一次回复')]) },
          { exit: 0, stdout: waitDoc('th-1', [botText('m2', T0 + 105, '存好之后接上了')]) }
        ]
      },
      { bot: BOT_ID }
    )
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
    await until(async () => Boolean((await stateFile(h.dir))?.pending?.omt_om_1), 'recovery record written')
    await chmod(h.dir, 0o500)
    try {
      await until(() => h.patches().some((p) => p.includes('第一次回复')), 'first reply')
      const first = h.patches().find((p) => p.includes('第一次回复'))!
      assert.match(first, /没能存进状态文件/)
      assert.match(first, /th-1/, 'the conversation id is shown for recovery')
      assert.match(first, /template\W+red/, 'shown as an error card')
      assert.match(h.lines.join('\n'), /Could not save topic omt_om_1 → th-1/)

      await h.deliver({ messageId: 'om_2', senderOpenId: KINSO, text: '还在吗', threadId: 'omt_om_1', mentionBot: true })
      await until(() => h.patches().some((p) => p.includes('先不发')), 'refused while unsaved')
      assert.deepEqual(await sendTasks(h.fake), ['new'], 'no second conversation for the topic')
    } finally {
      await chmod(h.dir, 0o700)
    }

    await h.deliver({ messageId: 'om_3', senderOpenId: KINSO, text: '现在呢', threadId: 'omt_om_1' })
    await until(() => h.patches().some((p) => p.includes('存好之后接上了')), 'continued after the save')
    assert.deepEqual(await sendTasks(h.fake), ['new', 'th-1'])
    assert.equal((await storedLinks(h.dir)).omt_om_1?.mausbotThreadId, 'th-1')
    await h.stop()
  })

  it('on a graceful stop, a queued follow-up is not sent and its sender is told to resend', async () => {
    const h = await harness(
      {
        send: [
          { exit: 0, stdout: sentDoc('th-1', T0), delayMs: 5000 },
          { exit: 0, stdout: sentDoc('th-1', T0 + 100) }
        ]
      },
      { bot: BOT_ID }
    )
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
    await until(async () => (await sendTasks(h.fake)).length === 1, 'first message being sent')
    await h.deliver({ messageId: 'om_2', senderOpenId: KINSO, text: '再补一句', rootId: 'om_1', threadId: 'omt_om_1' })
    await until(() => h.replies().some((c) => c.url.includes('/om_2/reply') && JSON.stringify(c.data).includes('已排队')), 'queued notice')

    await h.stop()
    const notice = h.replies().find((c) => c.url.includes('/om_2/reply') && JSON.stringify(c.data).includes('没有送到 MausBot'))
    assert.ok(notice, 'the queued sender is told the message was not sent')
    assert.match(JSON.stringify(notice!.data), /请稍后重发/)
    assert.equal((notice!.data as { reply_in_thread?: boolean }).reply_in_thread, true, 'in the original topic')
    const sends = (await h.fake.calls()).filter((c) => c.args[0] === 'send')
    assert.deepEqual(sends.map((c) => c.stdin), ['第一句'], 'the queued follow-up never reached MausBot')
  })

  it('on a stop, a queued follow-up is told to resend even while the card ahead of it never finishes updating', async () => {
    const h = await harness(
      { send: [{ exit: 0, stdout: sentDoc('th-1', T0), delayMs: 5000 }] },
      { bot: BOT_ID },
      undefined,
      { holdCardUpdates: true }
    )
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
    await until(async () => (await sendTasks(h.fake)).length === 1, 'first message being sent')
    await h.deliver({ messageId: 'om_2', senderOpenId: KINSO, text: '再补一句', rootId: 'om_1', threadId: 'omt_om_1' })
    await until(() => h.replies().some((c) => c.url.includes('/om_2/reply') && JSON.stringify(c.data).includes('已排队')), 'queued notice')

    const started = Date.now()
    const shutdown = h.running.service.shutdown(3000)
    await until(() => h.patches().length > 0, 'the first card update is stuck')
    await until(
      () => h.replies().some((c) => c.url.includes('/om_2/reply') && JSON.stringify(c.data).includes('没有送到 MausBot')),
      'resend notice while the card update is still stuck'
    )
    await shutdown
    assert.ok(Date.now() - started < 4500, 'the stop still gives up after its time limit')
    h.releaseCardUpdates()
    const sends = (await h.fake.calls()).filter((c) => c.args[0] === 'send')
    assert.deepEqual(sends.map((c) => c.stdin), ['第一句'], 'the queued follow-up never reached MausBot')
    await h.stop()
  })

  it('on a stop, a message MausBot has not answered yet gets a resend hint on its card', async () => {
    const h = await harness({ send: [{ exit: 0, stdout: sentDoc('th-1', T0), delayMs: 5000 }] }, { bot: BOT_ID })
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
    await until(async () => (await sendTasks(h.fake)).length === 1, 'message handed to MausBot, no answer yet')

    const started = Date.now()
    await h.running.service.shutdown(3000)
    assert.ok(Date.now() - started < 3000, 'answered before the time limit')
    const card = h.patches().find((p) => p.includes('没等到 MausBot 的回复'))
    assert.ok(card, 'the unanswered card says the bridge stopped')
    assert.match(card!, /请先到 MausBot 查看/)
    assert.match(card!, /请稍后重发/)
    assert.deepEqual(await verbs(h.fake), ['send'], 'no wait was started after the stop')
    await h.stop()
  })

  it('on a stop, a queued follow-up is told to resend even while its queued notice has not gone out', async () => {
    const h = await harness(
      { send: [{ exit: 0, stdout: sentDoc('th-1', T0), delayMs: 5000 }] },
      { bot: BOT_ID },
      undefined,
      { holdQueuedNotice: true }
    )
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
    await until(async () => (await sendTasks(h.fake)).length === 1, 'first message being sent')
    await h.deliver({ messageId: 'om_2', senderOpenId: KINSO, text: '再补一句', rootId: 'om_1', threadId: 'omt_om_1' })
    await until(() => h.replies().some((c) => c.url.includes('/om_2/reply') && JSON.stringify(c.data).includes('已排队')), 'queued notice in flight')

    const started = Date.now()
    await h.running.service.shutdown(3000)
    assert.ok(Date.now() - started < 3000, 'answered before the time limit')
    const notice = h.replies().find((c) => c.url.includes('/om_2/reply') && JSON.stringify(c.data).includes('没有送到 MausBot'))
    assert.ok(notice, 'the queued sender is told to resend although the queued notice is still stuck')
    assert.equal((notice!.data as { reply_in_thread?: boolean }).reply_in_thread, true, 'in the original topic')
    h.releaseQueuedNotice()
    const sends = (await h.fake.calls()).filter((c) => c.args[0] === 'send')
    assert.deepEqual(sends.map((c) => c.stdin), ['第一句'], 'the queued follow-up never reached MausBot')
    await h.stop()
  })

  const cardFailures = [
    ['the first "处理中" card has not come back', { replyCard: 'hold' }],
    ['the first "处理中" card failed with HTTP 502', { replyCard: 'fail' }],
    ['updating the card to the stop notice fails with HTTP 502', { failCardUpdates: true }]
  ] as const
  for (const [label, options] of cardFailures) {
    it(`on a stop, the resend hint falls back to a text reply when ${label}`, async () => {
      const h = await harness({ send: [{ exit: 0, stdout: sentDoc('th-1', T0), delayMs: 5000 }] }, { bot: BOT_ID }, undefined, options)
      await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
      await until(() => h.replies().some((c) => c.url.includes('/om_1/reply') && isCard(c)), 'first card requested')
      const cardBack = !('replyCard' in options && options.replyCard === 'hold')
      if (cardBack) await until(async () => (await sendTasks(h.fake)).length === 1, 'message handed to MausBot')

      const started = Date.now()
      await h.running.service.shutdown(3000)
      assert.ok(Date.now() - started < 3000, 'answered before the time limit')
      const hint = h.replies().find((c) => c.url.includes('/om_1/reply') && isText(c) && JSON.stringify(c.data).includes('请稍后重发'))
      assert.ok(hint, 'a text reply to the original message carries the hint')
      assert.equal((hint!.data as { reply_in_thread?: boolean }).reply_in_thread, true, 'in the original topic')
      assert.match(JSON.stringify(hint!.data), /请稍后重发/)
      assert.match(JSON.stringify(hint!.data), cardBack ? /没等到 MausBot 的回复/ : /这条没有送到 MausBot/)
      if (!cardBack) assert.deepEqual(await sendTasks(h.fake), [], 'nothing reached MausBot')
      await h.stop()
    })
  }

  it('a stop exits within 10 seconds while the state file write hangs, and the resend hint goes out first', async () => {
    let writes = 0
    const f = await fixture({ send: [{ exit: 0, stdout: sentDoc('th-1', T0) }] }, { bot: BOT_ID }, undefined, {
      // The first write (the topic's recovery record) never finishes.
      threadMapOptions: { beforeWrite: () => (++writes === 1 ? new Promise<void>(() => {}) : Promise.resolve()) }
    })
    let exited!: (code: number) => void
    const exit = new Promise<number>((resolve) => (exited = resolve))
    let exitedAt = 0
    const signals: Partial<Record<'SIGINT' | 'SIGTERM', () => void>> = {}
    const io: ProcessIo = {
      exit: (code) => {
        exitedAt = Date.now()
        exited(code)
      },
      error: () => {},
      onSignal: (signal, handler) => (signals[signal] = handler)
    }
    await runService(env, f.deps, io)
    await f.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
    await until(() => writes === 1, 'state file write in progress')

    const started = Date.now()
    signals.SIGTERM!()
    await until(() => f.patches().some((p) => p.includes('没等到 MausBot 的回复')), 'resend hint')
    assert.ok(Date.now() - started < 2000, 'the hint does not wait for the write')
    assert.equal(await exit, 0)
    assert.ok(exitedAt - started <= 10_300, `exited ${exitedAt - started}ms after the stop signal`)
    assert.match(f.lines.join('\n'), /still being written when the stop time limit ran out/)
    assert.deepEqual(await sendTasks(f.fake), [], 'nothing reached MausBot')
  })

  it('when the first card fails with HTTP 502, a text reply opens the topic, its id goes into the recovery record, and the next @ continues it', async () => {
    const script: FakeScript = {
      send: [
        { exit: 0, stdout: sentDoc('th-1', T0), delayMs: 800 },
        { exit: 0, stdout: sentDoc('th-1', T0 + 100) }
      ],
      wait: [
        { exit: 0, stdout: waitDoc('th-1', [botText('m1', T0 + 5, '第一次回复')]) },
        { exit: 0, stdout: waitDoc('th-1', [botText('m2', T0 + 105, '同话题接上了')]) }
      ]
    }
    const h = await harness(script, { bot: BOT_ID }, undefined, { replyCard: 'fail' })
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
    await until(async () => Boolean((await stateFile(h.dir))?.pending?.omt_om_1), 'recovery record written under the text reply\'s topic')
    const notice = h.replies().find((c) => c.url.includes('/om_1/reply') && isText(c))
    assert.ok(notice, 'a text reply went to the original message')
    assert.match(JSON.stringify(notice!.data), /这条正在处理，结果待核对/)
    assert.doesNotMatch(JSON.stringify(notice!.data), /已交给 MausBot/)
    assert.equal((notice!.data as { reply_in_thread?: boolean }).reply_in_thread, true, 'in a thread, so Feishu returns its id')
    const textFirst = h.calls.indexOf(notice!)
    assert.ok(textFirst > h.calls.findIndex((c) => c.url.includes('/om_1/reply') && isCard(c)), 'after the failed card')

    await until(() => h.replies().some((c) => isPlain(c) && JSON.stringify(c.data).includes('第一次回复')), 'answer as a plain reply')
    assert.equal((await storedLinks(h.dir)).omt_om_1?.mausbotThreadId, 'th-1')

    // Same topic, @ again: the card fails again, but the topic is known, so it joins the conversation.
    await h.deliver({ messageId: 'om_2', senderOpenId: KINSO, text: '接着说', rootId: 'om_1', threadId: 'omt_om_1', mentionBot: true })
    await until(() => h.replies().some((c) => isPlain(c) && JSON.stringify(c.data).includes('同话题接上了')), 'second answer')
    assert.deepEqual(await sendTasks(h.fake), ['new', 'th-1'], 'no second conversation')
    assert.ok(!h.replies().some((c) => c.url.includes('/om_2/reply') && JSON.stringify(c.data).includes('结果待核对')), 'no extra notice in a known topic')
    await h.stop()

    const again = await harness(
      { send: [{ exit: 0, stdout: sentDoc('th-1', T0 + 200) }], wait: [{ exit: 0, stdout: waitDoc('th-1', [botText('m3', T0 + 205, '重启后也接上了')]) }] },
      { bot: BOT_ID },
      h.dir
    )
    await again.deliver({ messageId: 'om_3', senderOpenId: KINSO, text: '还在吗', rootId: 'om_1', threadId: 'omt_om_1', mentionBot: true })
    await until(() => again.patches().some((p) => p.includes('重启后也接上了')), 'reply after restart')
    assert.deepEqual(await sendTasks(again.fake), ['th-1'])
    await again.stop()
  })

  it('when the first card and the text reply both fail, nothing goes to MausBot and saved topics are untouched', async () => {
    const options: FixtureOptions = {}
    const h = await harness(
      {
        send: [
          { exit: 0, stdout: sentDoc('th-0', T0) },
          { exit: 0, stdout: sentDoc('th-1', T0 + 100) }
        ],
        wait: [
          { exit: 0, stdout: waitDoc('th-0', [botText('m0', T0 + 5, '早先的话题')]) },
          { exit: 0, stdout: waitDoc('th-1', [botText('m1', T0 + 105, '重发后的回复')]) }
        ]
      },
      { bot: BOT_ID },
      undefined,
      options
    )
    await h.deliver({ messageId: 'om_0', senderOpenId: KINSO, text: '早先', mentionBot: true })
    await until(() => h.patches().some((p) => p.includes('早先的话题')), 'earlier topic answered')
    const before = await stateFile(h.dir)
    assert.equal(before?.links.omt_om_0 !== undefined, true)

    options.replyCard = 'fail'
    options.failPlainReplies = true
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
    await until(() => h.lines.join('\n').includes('Feishu took neither the card nor the text reply'), 'gave up before MausBot')
    await until(() => h.lines.join('\n').includes('Could not send the not-sent notice'), 'tried the existing plain-reply fallback')
    const toOm1 = h.replies().filter((c) => c.url.includes('/om_1/reply'))
    assert.equal(toOm1.filter(isCard).length, 1, 'the card was tried once')
    assert.ok(toOm1.some((c) => JSON.stringify(c.data).includes('结果待核对')), 'the text notice was tried')
    assert.ok(toOm1.some((c) => JSON.stringify(c.data).includes('这条没有发给 MausBot')), 'then the not-sent notice')
    assert.deepEqual(await sendTasks(h.fake), ['new'], 'no conversation was opened for a topic nobody could find again')
    assert.deepEqual(await stateFile(h.dir), before, 'no recovery record was added or dropped')

    // Once Feishu works again, a resend opens exactly one new topic and conversation.
    options.replyCard = undefined
    options.failPlainReplies = false
    await h.deliver({ messageId: 'om_2', senderOpenId: KINSO, text: '重发一次', mentionBot: true })
    await until(() => h.patches().some((p) => p.includes('重发后的回复')), 'resend answered')
    assert.deepEqual(await sendTasks(h.fake), ['new', 'new'])
    assert.deepEqual(Object.keys(await storedLinks(h.dir)).sort(), ['omt_om_0', 'omt_om_2'])
    await h.stop()
  })

  it('when the text reply after a failed first card comes back without a thread id, nothing goes to MausBot and the topic file is unchanged', async () => {
    const options: FixtureOptions = {}
    const h = await harness(
      {
        send: [{ exit: 0, stdout: sentDoc('th-0', T0) }],
        wait: [{ exit: 0, stdout: waitDoc('th-0', [botText('m0', T0 + 5, '早先的话题')]) }]
      },
      { bot: BOT_ID },
      undefined,
      options
    )
    await h.deliver({ messageId: 'om_0', senderOpenId: KINSO, text: '早先', mentionBot: true })
    await until(() => h.patches().some((p) => p.includes('早先的话题')), 'earlier topic answered')
    const before = await readFile(path.join(h.dir, 'threads.json'), 'utf8')
    const callsBefore = (await h.fake.calls()).length

    options.replyCard = 'fail'
    options.textReplyNoThread = true
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
    await until(() => h.replies().some((c) => c.url.includes('/om_1/reply') && JSON.stringify(c.data).includes('请稍后重发')), 'resend notice')
    const toOm1 = h.replies().filter((c) => c.url.includes('/om_1/reply'))
    assert.equal(toOm1.filter(isCard).length, 1, 'the card was tried once')
    assert.ok(toOm1.some((c) => isText(c) && JSON.stringify(c.data).includes('结果待核对')), 'the text reply went out')
    assert.ok(
      toOm1.some((c) => JSON.stringify(c.data).includes('飞书没有返回话题号，这条没有发给 MausBot，请稍后重发')),
      'the original message got the resend notice'
    )
    assert.match(h.lines.join('\n'), /Feishu returned no thread id for the text reply/)
    assert.equal((await h.fake.calls()).length, callsBefore, 'MausBot was not called')
    assert.equal(await readFile(path.join(h.dir, 'threads.json'), 'utf8'), before, 'the topic file is byte-for-byte unchanged')
    await h.stop()
  })

  it('when the first send fails without a conversation id it keeps the recovery record and opens nothing in that topic', async () => {
    const h = await harness({ send: [{ exit: 1, stderr: 'connection reset' }] }, { bot: BOT_ID })
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
    await until(() => h.patches().some((p) => p.includes('第一条消息的发送结果待核对')), 'unconfirmed notice')
    const first = h.patches().find((p) => p.includes('第一条消息的发送结果待核对'))!
    assert.match(first, /调用 MausBot 命令行出错/, 'the CLI error is still shown')
    assert.match(first, /请到 MausBot 查看/)
    assert.match(first, /template\W+red/, 'shown as an error card')
    assert.ok(h.replies().some((c) => c.url.includes('/om_1/reply')), 'answered in the original topic')
    const send = (await h.fake.calls()).find((c) => c.args[0] === 'send')!
    assert.ok(!send.args.includes('--title'), 'no title tag is set')
    const record = (await stateFile(h.dir))?.pending
    assert.deepEqual(Object.keys(record ?? {}), ['omt_om_1'], 'the recovery record is kept')

    await h.deliver({ messageId: 'om_2', senderOpenId: KINSO, text: '还在吗', threadId: 'omt_om_1', mentionBot: true })
    await until(() => h.patches().filter((p) => p.includes('第一条消息的发送结果待核对')).length === 2, 'second notice')
    assert.deepEqual(await sendTasks(h.fake), ['new'], 'the second @ opens no new conversation')
    assert.deepEqual(await verbs(h.fake), ['send'], 'nothing else is called')
    await h.stop()

    const again = await harness(
      { send: [{ exit: 0, stdout: sentDoc('th-2', T0) }], wait: [{ exit: 0, stdout: waitDoc('th-2', [botText('m9', T0 + 5, '新话题的回复')]) }] },
      { bot: BOT_ID },
      h.dir
    )
    await again.deliver({ messageId: 'om_3', senderOpenId: KINSO, text: '重启后呢', rootId: 'om_1', threadId: 'omt_om_1' })
    await until(() => again.patches().some((p) => p.includes('第一条消息的发送结果待核对')), 'notice after restart')
    assert.deepEqual(await verbs(again.fake), [], 'nothing sent after the restart either')
    assert.deepEqual((await stateFile(h.dir))?.pending, record, 'the recovery record is unchanged')
    assert.deepEqual((await stateFile(h.dir))?.links, {})

    // A message in a new topic is not blocked.
    await again.deliver({ messageId: 'om_4', senderOpenId: KINSO, text: '新话题', mentionBot: true })
    await until(() => again.patches().some((p) => p.includes('新话题的回复')), 'new topic answered')
    assert.deepEqual(await sendTasks(again.fake), ['new'])
    await again.stop()
  })

  it('after a failed link save and a restart, the topic says the first send is unconfirmed and opens nothing', async () => {
    const h = await harness(
      {
        send: [{ exit: 0, stdout: sentDoc('th-1', T0), delayMs: 800 }],
        wait: [{ exit: 0, stdout: waitDoc('th-1', [botText('m1', T0 + 5, '第一次回复')]) }]
      },
      { bot: BOT_ID }
    )
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
    await until(async () => Boolean((await stateFile(h.dir))?.pending?.omt_om_1), 'recovery record written')
    await chmod(h.dir, 0o500)
    try {
      await until(() => h.patches().some((p) => p.includes('第一次回复')), 'first reply')
      assert.match(h.patches().find((p) => p.includes('第一次回复'))!, /没能存进状态文件/)
    } finally {
      await chmod(h.dir, 0o700)
    }
    const saved = await stateFile(h.dir)
    assert.deepEqual(Object.keys(saved?.links ?? {}), [], 'the link itself was not saved')
    assert.ok(!JSON.stringify(saved).includes('第一句'), 'the recovery record holds no message text')
    await h.stop()

    const again = await harness({ send: [{ exit: 0, stdout: sentDoc('th-2', T0 + 100) }] }, { bot: BOT_ID }, h.dir)
    await again.deliver({ messageId: 'om_2', senderOpenId: KINSO, text: '还在吗', rootId: 'om_1', threadId: 'omt_om_1' })
    await until(() => again.patches().some((p) => p.includes('第一条消息的发送结果待核对')), 'unconfirmed notice')
    assert.deepEqual(await verbs(again.fake), [], 'no lookup, no send, no new conversation')
    assert.deepEqual((await stateFile(h.dir))?.pending, saved?.pending, 'the recovery record is kept')
    await again.stop()
  })

  it('a first send that fails but names its conversation links the topic instead of leaving it unconfirmed', async () => {
    const h = await harness(
      {
        send: [
          { exit: 1, stdout: { taskId: 'th-1', error: 'wake failed' } },
          { exit: 0, stdout: sentDoc('th-1', T0 + 100) }
        ],
        wait: [{ exit: 0, stdout: waitDoc('th-1', [botText('m2', T0 + 105, '接上了')]) }]
      },
      { bot: BOT_ID }
    )
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
    await until(() => h.patches().some((p) => p.includes('调用 MausBot 命令行出错')), 'CLI error card')
    assert.ok(!h.patches().some((p) => p.includes('待核对')), 'not reported as unconfirmed')
    assert.equal((await storedLinks(h.dir)).omt_om_1?.mausbotThreadId, 'th-1')
    assert.equal((await stateFile(h.dir))?.pending, undefined)

    await h.deliver({ messageId: 'om_2', senderOpenId: KINSO, text: '再试', threadId: 'omt_om_1' })
    await until(() => h.patches().some((p) => p.includes('接上了')), 'continued')
    assert.deepEqual(await sendTasks(h.fake), ['new', 'th-1'])
    await h.stop()
  })

  it('when even the recovery record cannot be written it reports the error and sends nothing', async () => {
    const h = await harness({ send: [{ exit: 0, stdout: sentDoc('th-1', T0) }] }, { bot: BOT_ID })
    await chmod(h.dir, 0o500)
    try {
      await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true })
      await until(() => h.patches().some((p) => p.includes('这条先不发给 MausBot')), 'error card')
      assert.match(h.patches().find((p) => p.includes('这条先不发给 MausBot'))!, /template\W+red/)
      assert.deepEqual(await sendTasks(h.fake), [], 'nothing was sent')
    } finally {
      await chmod(h.dir, 0o700)
    }
    await h.stop()
  })

  it('a failing openmausbot command logs only its stage, exit code and error category', async () => {
    const leak = '我的银行卡号 6222 0000 1111'
    const h = await harness(
      { send: [{ exit: 1, stdout: { error: `could not deliver: ${leak}` }, stderr: `Error while sending "${leak}"` }] },
      { bot: BOT_ID }
    )
    await h.deliver({ messageId: 'om_1', senderOpenId: KINSO, text: leak, mentionBot: true })
    await until(() => h.patches().some((p) => p.includes('调用 MausBot 命令行出错')), 'CLI error card')
    const log = h.lines.join('\n')
    assert.match(log, /openmausbot send failed \(exit 1, cli-failed\)/)
    assert.ok(!log.includes('6222'), log)
    assert.ok(!log.includes('could not deliver') && !log.includes('Error while sending'), log)
    await h.stop()
  })

  it('refuses to start when the default bot cannot be resolved, and releases the thread map', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fb-standalone-'))
    await assert.rejects(harness({ bots: [{ exit: 0, stdout: { bots: [] } }] }, {}, dir), /No Chief of Staff bot found/)
    const h: { running: RunningBridge } = await harness({ bots: [BOTS] }, {}, dir)
    await h.running.stop()
  })
})
