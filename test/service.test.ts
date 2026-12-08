import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import * as Lark from '@larksuiteoapi/node-sdk'
import { BridgeService, type AgentResponder } from '../src/worker/bridge.ts'
import type { BridgeConfig } from '../src/worker/config.ts'
import {
  FeishuConnection,
  type CardActionPayload,
  type CardActionResponse,
  type FeishuConnectionOptions,
  type WsClientLike
} from '../src/worker/feishu/connection.ts'
import { parseFeishuMessageEvent, type ParsedFeishuMessage } from '../src/worker/feishu/messageParser.ts'
import type { EnrichedInboundResult } from '../src/worker/feishu/multimodal.ts'
import { testFeishuConnection } from '../src/worker/feishu/testConnection.ts'
import { runService, startBridge, StartupError, type ProcessIo } from '../src/worker/service.ts'
import { LogStore } from '../src/worker/store/logStore.ts'
import {
  APP_ID,
  BOT_OPEN_ID,
  FAKE_SECRET,
  cardAction,
  createFakeClient,
  createFakeHttp,
  createFakeWsFactory,
  eventually,
  textMessage
} from './helpers/fakeFeishu.ts'

const KINSO = 'ou_kinso'
const OUTSIDER = 'ou_outsider'

function captureLogs() {
  const lines: string[] = []
  return { logs: new LogStore((line) => lines.push(line)), lines }
}

function connection(overrides: Partial<FeishuConnectionOptions> = {}) {
  const { logs, lines } = captureLogs()
  const ws = createFakeWsFactory()
  const received: ParsedFeishuMessage[] = []
  const conn = new FeishuConnection({
    appId: APP_ID,
    appSecret: FAKE_SECRET,
    domain: 'feishu',
    botOpenId: BOT_OPEN_ID,
    logs,
    onMessage: async (_client, msg) => {
      received.push(msg)
    },
    createWsClient: ws.factory,
    ...overrides
  })
  return { conn, ws, received, lines }
}

const settle = () => new Promise((r) => setTimeout(r, 20))

function testConfig(overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  return {
    bot: '',
    allowedOpenIds: [KINSO],
    openmausbotPath: 'openmausbot',
    waitTimeout: '30m',
    stateFile: path.join(os.tmpdir(), `fb-unused-${process.pid}`, 'threads.json'),
    domain: 'feishu',
    ...overrides
  }
}

const echoAgent: AgentResponder = {
  name: 'echo',
  async respond({ text }) {
    return `收到：${text}`
  }
}

/** Settings plus a stand-in agent, so these tests need no config file and no openmausbot. */
const offline = { config: testConfig(), agent: echoAgent }

describe('FeishuConnection lifecycle', () => {
  it('refuses a second start() while running or starting', async () => {
    const { conn } = connection()
    const first = conn.start()
    await assert.rejects(conn.start(), /already started/)
    await first
    assert.equal(conn.running, true)
    await assert.rejects(conn.start(), /already started/)
    conn.stop()
  })

  it('drops events from the retired socket and delivers through the new one after restart', async () => {
    const { conn, ws, received } = connection()
    await conn.start()
    const old = ws.sockets[0]!
    await old.deliver(textMessage({ messageId: 'om_1', senderOpenId: KINSO, text: 'hi', chatType: 'p2p' }))
    await eventually(() => received.length === 1, 'first message')

    conn.stop()
    assert.equal(old.closed, true)
    assert.equal(conn.running, false)
    await old.deliver(textMessage({ messageId: 'om_2', senderOpenId: KINSO, text: 'late', chatType: 'p2p' }))
    await settle()
    assert.equal(received.length, 1, 'stale socket must not deliver after stop()')

    await conn.start()
    const fresh = ws.sockets[1]!
    assert.notEqual(fresh, old)
    await fresh.deliver(textMessage({ messageId: 'om_3', senderOpenId: KINSO, text: 'again', chatType: 'p2p' }))
    await old.deliver(textMessage({ messageId: 'om_4', senderOpenId: KINSO, text: 'ghost', chatType: 'p2p' }))
    await eventually(() => received.length === 2, 'message after restart')
    await settle()
    assert.deepEqual(received.map((m) => m.messageId), ['om_1', 'om_3'])
    conn.stop()
  })

  it('stays stopped when stop() lands while start() is still connecting', async () => {
    const { logs } = captureLogs()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const received: string[] = []
    let dispatcher: { invoke(d: unknown, p: { needCheck: boolean }): Promise<unknown> } | undefined
    const conn = new FeishuConnection({
      appId: APP_ID,
      appSecret: FAKE_SECRET,
      domain: 'feishu',
      botOpenId: BOT_OPEN_ID,
      logs,
      onMessage: async (_c, msg) => {
        received.push(msg.messageId)
      },
      createWsClient: (): WsClientLike => ({
        async start({ eventDispatcher }) {
          dispatcher = eventDispatcher
          await gate
        },
        close() {}
      })
    })
    const starting = conn.start()
    conn.stop()
    release()
    await assert.rejects(starting, /stopped before it connected/)
    assert.equal(conn.running, false)
    await dispatcher!.invoke(textMessage({ messageId: 'om_x', senderOpenId: KINSO, text: 'x', chatType: 'p2p' }), {
      needCheck: false
    })
    await settle()
    assert.deepEqual(received, [])
  })

  it('returns to idle after a failed handshake and can start again', async () => {
    const { logs } = captureLogs()
    let fail = true
    const ws = createFakeWsFactory({ failStart: () => fail })
    const conn = new FeishuConnection({
      appId: APP_ID,
      appSecret: FAKE_SECRET,
      domain: 'feishu',
      logs,
      onMessage: async () => {},
      createWsClient: ws.factory
    })
    await assert.rejects(conn.start(), /handshake failed/)
    assert.equal(conn.running, false)
    assert.equal(ws.sockets[0]!.closed, true)
    fail = false
    await conn.start()
    assert.equal(conn.running, true)
    conn.stop()
  })

  it('rejects a malformed App ID before opening a socket', async () => {
    const { conn, ws } = connection({ appId: 'cli_nope' })
    await assert.rejects(conn.start(), /Invalid App ID/)
    assert.equal(ws.sockets.length, 0)
    assert.equal(conn.running, false)
  })
})

describe('card.action.trigger', () => {
  it('routes a button click to onCardAction with the parsed payload and returns its response', async () => {
    const payloads: CardActionPayload[] = []
    const { conn, ws } = connection({
      onCardAction: async (_client, payload) => {
        payloads.push(payload)
        return { toast: { type: 'success', content: 'ok' } }
      }
    })
    await conn.start()
    const res = await ws.sockets[0]!.deliver(cardAction(KINSO, { action: 'stop', botId: APP_ID, sessionKey: 'oc_1:om_1' }))
    assert.deepEqual(res, { toast: { type: 'success', content: 'ok' } })
    assert.deepEqual(payloads, [
      { operatorOpenId: KINSO, openMessageId: 'om_card_1', action: 'stop', sessionKey: 'oc_1:om_1' }
    ])

    const followup = await ws.sockets[0]!.deliver(cardAction(KINSO, { action: 'followup', prompt: ' 再说说 ' }))
    assert.deepEqual(followup, { toast: { type: 'success', content: 'ok' } })
    assert.deepEqual(payloads[1], {
      operatorOpenId: KINSO,
      openMessageId: 'om_card_1',
      action: 'followup',
      prompt: '再说说',
      chatId: 'oc_1',
      chatType: 'p2p'
    })
    conn.stop()
  })

  it('answers malformed events, missing handlers and handler errors with a toast', async () => {
    const withHandler = connection({
      onCardAction: async () => {
        throw new Error('boom')
      }
    })
    await withHandler.conn.start()
    const ws = withHandler.ws.sockets[0]!
    assert.deepEqual(await ws.deliver(cardAction(KINSO, { action: 'fab_stop_task', sessionKey: 'k' })), {
      toast: { type: 'warning', content: '无效的卡片操作' }
    })
    assert.deepEqual(await ws.deliver(cardAction(KINSO, { action: 'approve' })), {
      toast: { type: 'warning', content: '无效的卡片操作' }
    })
    assert.deepEqual(await ws.deliver(cardAction(KINSO, { action: 'reject', token: 't' })), {
      toast: { type: 'error', content: '操作失败' }
    })
    withHandler.conn.stop()
    assert.deepEqual(await ws.deliver(cardAction(KINSO, { action: 'reject', token: 't' })), {})

    const without = connection()
    await without.conn.start()
    assert.deepEqual(await without.ws.sockets[0]!.deliver(cardAction(KINSO, { action: 'stop', sessionKey: 'k' })), {
      toast: { type: 'warning', content: '无效的卡片操作' }
    })
    without.conn.stop()
  })
})

describe('REST client logging', () => {
  it('does not print the App Secret when the token request times out', async () => {
    const { logs, lines } = captureLogs()
    const { http, calls } = createFakeHttp((call) => {
      const err = Object.assign(new Error('timeout of 10000ms exceeded'), {
        name: 'AxiosError',
        code: 'ECONNABORTED',
        config: {
          url: call.url,
          method: call.method,
          data: JSON.stringify({ app_id: APP_ID, app_secret: FAKE_SECRET }),
          headers: { Authorization: `Bearer ${FAKE_SECRET}` }
        },
        request: { _header: `POST ${call.url}\r\n${FAKE_SECRET}` }
      })
      throw err
    })
    const conn = new FeishuConnection({
      appId: APP_ID,
      appSecret: FAKE_SECRET,
      domain: 'feishu',
      logs,
      onMessage: async () => {},
      httpInstance: http
    })

    const consoleOut: string[] = []
    const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug }
    for (const key of Object.keys(saved) as (keyof typeof saved)[]) {
      console[key] = (...args: unknown[]) => {
        consoleOut.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a, null, 0) ?? String(a))).join(' '))
      }
    }
    try {
      await conn.client.im.v1.message
        .reply({ path: { message_id: 'om_1' }, data: { msg_type: 'text', content: '{"text":"hi"}' } })
        .catch(() => undefined)
    } finally {
      Object.assign(console, saved)
    }

    assert.ok(calls.some((c) => c.url.includes('tenant_access_token')), 'the token endpoint was called')
    assert.ok(lines.some((l) => l.includes('[lark-sdk]') && l.includes('ECONNABORTED')), lines.join('\n'))
    const everything = [...lines, ...consoleOut].join('\n')
    assert.ok(!everything.includes(FAKE_SECRET), everything)
    assert.ok(!everything.includes('app_secret'), everything)
  })
})

function parsed(params: Parameters<typeof textMessage>[0]): ParsedFeishuMessage {
  const raw = (textMessage(params) as { event: Parameters<typeof parseFeishuMessageEvent>[0] }).event
  const msg = parseFeishuMessageEvent(raw, BOT_OPEN_ID)
  assert.ok(msg)
  return msg
}

function fakeEnrich(voiceTranscript?: string) {
  return async ({ msg }: { msg: ParsedFeishuMessage }): Promise<EnrichedInboundResult> => ({
    promptText: voiceTranscript ?? msg.cleanText,
    ...(voiceTranscript ? { voiceTranscript } : {}),
    downloadedImages: [],
    downloadedFiles: [],
    warnings: []
  })
}

function controllableAgent() {
  const calls: { text: string; signal: AbortSignal }[] = []
  let release: (() => void) | undefined
  let hold = false
  const agent: AgentResponder = {
    name: '测试智能体',
    async respond({ text, signal }) {
      calls.push({ text, signal })
      if (hold) {
        await new Promise<void>((resolve) => {
          release = resolve
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      }
      return `答复：${text}`
    }
  }
  return {
    agent,
    calls,
    holdNext() {
      hold = true
    },
    release() {
      hold = false
      release?.()
    }
  }
}

function bridge(opts: { confirm?: boolean; voice?: string } = {}) {
  const { logs, lines } = captureLogs()
  const agent = controllableAgent()
  const { client, sent } = createFakeClient()
  const service = new BridgeService({
    logs,
    allowedOpenIds: [KINSO],
    agent: agent.agent,
    ...(opts.confirm ? { confirmBeforeSend: true } : {}),
    botKey: APP_ID,
    enrich: fakeEnrich(opts.voice) as unknown as NonNullable<ConstructorParameters<typeof BridgeService>[0]['enrich']>
  })
  return { service, agent, client, sent, lines }
}

function tokenFromConfirmCard(content: string): string {
  const match = /"token":"([^"]+)"/.exec(content)
  assert.ok(match, `confirm card carries a token: ${content}`)
  return match[1]!
}

describe('BridgeService', () => {
  it('answers an allowlisted @mention in the topic and patches the card to done', async () => {
    const { service, client, sent, agent } = bridge()
    await service.handleMessage(client, parsed({ messageId: 'om_1', senderOpenId: KINSO, text: '查一下', mentionBot: true }))
    assert.equal(agent.calls[0]!.text, '查一下')
    assert.equal(sent[0]!.kind, 'reply')
    assert.equal(sent[0]!.messageId, 'om_1')
    assert.equal(sent[0]!.replyInThread, true)
    assert.match(sent[0]!.content, /"action":"stop"/)
    const patch = sent.find((s) => s.kind === 'patch')
    assert.ok(patch)
    assert.match(patch.content, /答复：查一下/)
    assert.doesNotMatch(patch.content, /"action":"stop"/)
    assert.equal(service.activeTasks, 0)
  })

  it('passes the voice transcript to the agent and shows it on the reply card', async () => {
    const { service, client, sent, agent } = bridge({ voice: '帮我看下今天的订单' })
    await service.handleMessage(client, parsed({ messageId: 'om_v', senderOpenId: KINSO, text: '', chatType: 'p2p' }))
    assert.equal(agent.calls[0]!.text, '帮我看下今天的订单')
    const patch = sent.find((s) => s.kind === 'patch')
    assert.ok(patch)
    assert.match(patch.content, /语音识别/)
    assert.match(patch.content, /答复：帮我看下今天的订单/)
  })

  it('ignores senders outside the allowlist and group messages without an @mention', async () => {
    const { service, client, sent, agent, lines } = bridge()
    await service.handleMessage(client, parsed({ messageId: 'om_1', senderOpenId: OUTSIDER, text: 'hi', chatType: 'p2p' }))
    await service.handleMessage(client, parsed({ messageId: 'om_2', senderOpenId: KINSO, text: 'chatter' }))
    assert.equal(agent.calls.length, 0)
    assert.equal(sent.length, 0)
    assert.ok(lines.some((l) => l.includes('om_1') && l.includes('allowlist')))
  })

  it('only lets the initiator stop a running task', async () => {
    const { service, client, sent, agent } = bridge()
    agent.holdNext()
    const run = service.handleMessage(client, parsed({ messageId: 'om_1', senderOpenId: KINSO, text: '慢慢来', chatType: 'p2p' }))
    await eventually(() => agent.calls.length === 1, 'agent started')
    const sessionKey = 'oc_1:om_1'

    const refused = await service.handleCardAction(client, { action: 'stop', sessionKey, operatorOpenId: OUTSIDER })
    assert.deepEqual(refused, { toast: { type: 'error', content: '只有发起人可以停止这个任务' } })
    assert.equal(agent.calls[0]!.signal.aborted, false)

    const stopped = await service.handleCardAction(client, { action: 'stop', sessionKey, operatorOpenId: KINSO })
    assert.deepEqual(stopped, { toast: { type: 'success', content: '已停止等待回复' } })
    await run
    const patch = sent.find((s) => s.kind === 'patch')
    assert.ok(patch)
    assert.match(patch.content, /已停止等待回复。MausBot 里的任务可能还在继续/)
    assert.equal(service.activeTasks, 0)

    const late = await service.handleCardAction(client, { action: 'stop', sessionKey, operatorOpenId: KINSO })
    assert.deepEqual(late, { toast: { type: 'info', content: '任务已经结束了' } })
  })

  it('in confirm mode only the initiator can approve or reject, and reject runs nothing', async () => {
    const { service, client, sent, agent } = bridge({ confirm: true })
    await service.handleMessage(client, parsed({ messageId: 'om_1', senderOpenId: KINSO, text: '执行', chatType: 'p2p' }))
    assert.equal(agent.calls.length, 0)
    const token = tokenFromConfirmCard(sent[0]!.content)

    const intruder = await service.handleCardAction(client, { action: 'approve', token, operatorOpenId: OUTSIDER })
    assert.deepEqual(intruder, { toast: { type: 'error', content: '只有发起人可以确认或取消' } })

    const rejected = await service.handleCardAction(client, { action: 'reject', token, operatorOpenId: KINSO })
    assert.equal(rejected.toast?.content, '已取消')
    assert.equal(rejected.card?.type, 'raw')
    await settle()
    assert.equal(agent.calls.length, 0)
    const again = await service.handleCardAction(client, { action: 'approve', token, operatorOpenId: KINSO })
    assert.deepEqual(again, { toast: { type: 'warning', content: '确认已过期或已处理' } })

    await service.handleMessage(client, parsed({ messageId: 'om_2', senderOpenId: KINSO, text: '这次执行', chatType: 'p2p' }))
    const token2 = tokenFromConfirmCard(sent.at(-1)!.content)
    const approved: CardActionResponse = await service.handleCardAction(client, {
      action: 'approve',
      token: token2,
      operatorOpenId: KINSO
    })
    assert.equal(approved.toast?.content, '已确认')
    await eventually(() => sent.some((s) => s.kind === 'patch' && s.content.includes('答复：这次执行')), 'approved run')
    assert.deepEqual(agent.calls.map((c) => c.text), ['这次执行'])
  })

  it('queues a follow-up that arrives before the first reply card opened the thread (review replay)', async () => {
    const { logs } = captureLogs()
    const { client, sent } = createFakeClient()
    const requests: { text: string; topic?: string }[] = []
    let releaseEnrich!: () => void
    const firstEnrich = new Promise<void>((resolve) => (releaseEnrich = resolve))
    const service = new BridgeService({
      logs,
      allowedOpenIds: [KINSO],
      botKey: APP_ID,
      agent: {
        name: '测试智能体',
        async respond({ text, topic }) {
          requests.push({ text, ...(topic ? { topic } : {}) })
          return `答复：${text}`
        }
      },
      enrich: (async ({ msg }: { msg: ParsedFeishuMessage }) => {
        if (msg.messageId === 'om_1') await firstEnrich
        return { promptText: msg.cleanText, downloadedImages: [], downloadedFiles: [], warnings: [] }
      }) as unknown as NonNullable<ConstructorParameters<typeof BridgeService>[0]['enrich']>
    })
    const first = service.handleMessage(client, parsed({ messageId: 'om_1', senderOpenId: KINSO, text: '第一句', mentionBot: true }))
    await settle()
    assert.equal(sent.length, 0, 'no reply card yet')
    // Feishu already put the follow-up in a thread rooted at om_1; no @mention.
    const second = service.handleMessage(
      client,
      parsed({ messageId: 'om_2', senderOpenId: KINSO, text: '再补一句', rootId: 'om_1', threadId: 'omt_om_1' })
    )
    await settle()
    assert.deepEqual(requests, [], 'the follow-up waits for the first message')
    releaseEnrich()
    await Promise.all([first, second])
    assert.deepEqual(requests, [
      { text: '第一句', topic: 'omt_om_1' },
      { text: '再补一句', topic: 'omt_om_1' }
    ])
    assert.ok(sent.some((m) => m.messageId === 'om_2' && m.content.includes('已排队')), 'told it is queued')
  })

  it('accepts follow-up buttons only from allowlisted operators', async () => {
    const { service, client, sent, agent } = bridge()
    const base = { action: 'followup' as const, prompt: '继续', chatId: 'oc_1', chatType: 'group' as const, openMessageId: 'om_card' }
    const refused = await service.handleCardAction(client, { ...base, operatorOpenId: OUTSIDER })
    assert.deepEqual(refused, { toast: { type: 'error', content: '你不在这个机器人的允许名单里' } })
    await settle()
    assert.equal(agent.calls.length, 0)

    const ok = await service.handleCardAction(client, { ...base, operatorOpenId: KINSO })
    assert.deepEqual(ok, { toast: { type: 'success', content: '已发送追问' } })
    await eventually(() => sent.some((s) => s.kind === 'patch' && s.content.includes('答复：继续')), 'follow-up run')
    assert.equal(sent[0]!.messageId, 'om_card')
  })
})

describe('startBridge (offline smoke)', () => {
  const env = { FEISHU_APP_ID: APP_ID, FEISHU_APP_SECRET: FAKE_SECRET }

  it('starts, receives a message over the long connection and replies in the topic', async () => {
    const { logs, lines } = captureLogs()
    const ws = createFakeWsFactory()
    const { http, calls } = createFakeHttp((call) => {
      if (call.url.includes('tenant_access_token')) return { code: 0, tenant_access_token: 't-fake', expire: 7200 }
      if (call.url.includes('/reply')) return { code: 0, data: { message_id: 'om_reply' } }
      if (call.method === 'patch') return { code: 0, data: {} }
      throw new Error(`unexpected ${call.method} ${call.url}`)
    })
    const running = await startBridge(env, {
      ...offline,
      logs,
      probe: async (args) => {
        assert.equal(args.appSecret, FAKE_SECRET)
        assert.ok(args.logger, 'probe gets the safe logger')
        return { ok: true, botOpenId: BOT_OPEN_ID }
      },
      createConnection: (opts) => new FeishuConnection({ ...opts, httpInstance: http, createWsClient: ws.factory })
    })
    assert.equal(running.botOpenId, BOT_OPEN_ID)

    await ws.sockets[0]!.deliver(
      textMessage({ messageId: 'om_in', senderOpenId: KINSO, text: '你好', mentionBot: true, chatId: 'oc_team' })
    )
    await eventually(() => calls.some((c) => c.method === 'patch'), 'reply card patched')
    const reply = calls.find((c) => c.url.includes('/om_in/reply'))
    assert.ok(reply, calls.map((c) => `${c.method} ${c.url}`).join('\n'))
    assert.equal((reply.data as { reply_in_thread?: boolean }).reply_in_thread, true)
    const patch = calls.find((c) => c.method === 'patch')!
    assert.ok(patch.url.includes('om_reply'))
    assert.match(JSON.stringify(patch.data), /收到/)

    await ws.sockets[0]!.deliver(textMessage({ messageId: 'om_out', senderOpenId: OUTSIDER, text: '你好', mentionBot: true }))
    await settle()
    assert.equal(calls.filter((c) => c.url.includes('/reply')).length, 1)

    await running.stop()
    assert.equal(ws.sockets[0]!.closed, true)
    assert.ok(!lines.join('\n').includes(FAKE_SECRET))
  })

  it('fails with a StartupError that does not echo the secret when the identity probe fails', async () => {
    const { logs } = captureLogs()
    await assert.rejects(
      startBridge(env, {
        ...offline,
        logs,
        probe: async () => ({ ok: false, error: `invalid app_secret=${FAKE_SECRET}` }),
        createConnection: () => assert.fail('must not connect')
      }),
      (err: unknown) => {
        assert.ok(err instanceof StartupError)
        assert.ok(!err.message.includes(FAKE_SECRET), err.message)
        return true
      }
    )
    await assert.rejects(startBridge({}, { ...offline, logs }), /Missing environment variable\(s\): FEISHU_APP_ID, FEISHU_APP_SECRET/)
  })

  it('builds the Node entry and exits 1 with a clear message when credentials are missing', () => {
    const build = spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: process.cwd(), encoding: 'utf8' })
    assert.equal(build.status, 0, build.stderr)
    const env = { PATH: process.env.PATH ?? '' }
    const run = spawnSync(process.execPath, ['dist/feishu-bridge.mjs'], { cwd: process.cwd(), encoding: 'utf8', env, timeout: 10_000 })
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, /Missing environment variable\(s\): FEISHU_APP_ID, FEISHU_APP_SECRET/)
  })
})

/** A real SDK WSClient whose endpoint lookup answers 514 (credentials rejected). */
function rejectedWsFactory() {
  const { http, calls } = createFakeHttp((call) => {
    if (call.url.includes('/callback/ws/endpoint')) return { code: 514, msg: 'auth failed', data: {} }
    throw new Error(`unexpected ${call.method} ${call.url}`)
  })
  return {
    calls,
    factory: (params: ConstructorParameters<typeof Lark.WSClient>[0]) => new Lark.WSClient({ ...params, httpInstance: http })
  }
}

function captureIo() {
  const codes: number[] = []
  const errors: string[] = []
  const signals: Partial<Record<'SIGINT' | 'SIGTERM', () => void>> = {}
  const io: ProcessIo = {
    exit: (code) => codes.push(code),
    error: (line) => errors.push(line),
    onSignal: (signal, handler) => {
      signals[signal] = handler
    }
  }
  return { io, codes, errors, signals }
}

describe('startup readiness and terminal errors', () => {
  const env = { FEISHU_APP_ID: APP_ID, FEISHU_APP_SECRET: FAKE_SECRET }
  const probe = async () => ({ ok: true, botOpenId: BOT_OPEN_ID })

  it('a 514 from the handshake rejects start() and leaves the connection closed', async () => {
    const ws = rejectedWsFactory()
    const { conn, lines } = connection({ createWsClient: ws.factory })
    await assert.rejects(conn.start(), /code=514/)
    assert.equal(conn.running, false)
    assert.ok(ws.calls.some((c) => c.url.includes('/callback/ws/endpoint')))
    assert.ok(!lines.join('\n').includes(FAKE_SECRET))
  })

  it('npm start exits non-zero without printing Started when the handshake returns 514', async () => {
    const { logs, lines } = captureLogs()
    const ws = rejectedWsFactory()
    const { io, codes, errors } = captureIo()
    await runService(env, {
      ...offline,
      logs,
      probe,
      createConnection: (opts) => new FeishuConnection({ ...opts, createWsClient: ws.factory })
    }, io)
    assert.deepEqual(codes, [1])
    const output = [...lines, ...errors].join('\n')
    assert.doesNotMatch(output, /Started/)
    assert.match(errors.join('\n'), /514/)
    assert.ok(!output.includes(FAKE_SECRET))
  })

  it('reports Started only after the first onReady', async () => {
    const { logs, lines } = captureLogs()
    let ready: (() => void) | undefined
    const ws = createFakeWsFactory({ afterStart: (p) => (ready = () => p.onReady?.()) })
    let settled = false
    const starting = startBridge(env, {
      ...offline,
      logs,
      probe,
      createConnection: (opts) => new FeishuConnection({ ...opts, createWsClient: ws.factory })
    }).finally(() => (settled = true))
    await eventually(() => ready !== undefined, 'socket started')
    await settle()
    assert.equal(settled, false)
    assert.doesNotMatch(lines.join('\n'), /Started/)
    ready!()
    const running = await starting
    assert.match(lines.join('\n'), /Started for bot ou_bot_1/)
    await running.stop()
  })

  it('exits 1 when the connection ends for good after startup, and 0 on SIGTERM', async () => {
    let fail: (() => void) | undefined
    const ws = createFakeWsFactory({
      afterStart: (p) => {
        p.onReady?.()
        fail = () => p.onError?.(new Error('WebSocket reconnect exhausted after 3 attempts'))
      }
    })
    const first = captureIo()
    await runService(env, {
      ...offline,
      logs: captureLogs().logs,
      probe,
      createConnection: (opts) => new FeishuConnection({ ...opts, createWsClient: ws.factory })
    }, first.io)
    await eventually(() => fail !== undefined, 'connected')
    assert.deepEqual(first.codes, [])
    fail!()
    await eventually(() => first.codes.length > 0, 'fatal exit')
    assert.deepEqual(first.codes, [1])
    assert.equal(ws.sockets[0]!.closed, true)
    assert.match(first.errors.join('\n'), /reconnect exhausted/)

    const second = captureIo()
    const ws2 = createFakeWsFactory()
    await runService(env, {
      ...offline,
      logs: captureLogs().logs,
      probe,
      createConnection: (opts) => new FeishuConnection({ ...opts, createWsClient: ws2.factory })
    }, second.io)
    second.signals.SIGTERM!()
    await eventually(() => second.codes.length > 0, 'stop exit')
    assert.deepEqual(second.codes, [0])
    assert.equal(ws2.sockets[0]!.closed, true)
  })

  it('a stop signal before Feishu connects closes the socket and exits 0 without Started', async () => {
    const { logs, lines } = captureLogs()
    let connecting = false
    const ws = createFakeWsFactory({ afterStart: () => (connecting = true) })
    const { io, codes, errors, signals } = captureIo()
    const run = runService(env, {
      ...offline,
      logs,
      probe,
      createConnection: (opts) => {
        assert.ok(signals.SIGINT && signals.SIGTERM, 'signal handlers are registered before connecting')
        return new FeishuConnection({ ...opts, createWsClient: ws.factory })
      }
    }, io)
    await eventually(() => connecting, 'socket connecting')
    assert.deepEqual(codes, [])
    signals.SIGTERM!()
    await run
    assert.deepEqual(codes, [0])
    assert.equal(ws.sockets[0]!.closed, true)
    assert.deepEqual(errors, ['[feishu-bridge] SIGTERM received, stopping.'])
    const output = [...lines, ...errors].join('\n')
    assert.doesNotMatch(output, /Started/)
    assert.ok(!output.includes(FAKE_SECRET))
  })

  it('a stop signal during the identity probe exits 0 and never opens a socket', async () => {
    let probing!: () => void
    const probeStarted = new Promise<void>((r) => (probing = r))
    let answer!: () => void
    const probeAnswer = new Promise<void>((r) => (answer = r))
    const { io, codes, errors, signals } = captureIo()
    const run = runService(env, {
      ...offline,
      logs: captureLogs().logs,
      probe: async () => {
        probing()
        await probeAnswer
        return { ok: true, botOpenId: BOT_OPEN_ID }
      },
      createConnection: () => assert.fail('must not connect after a stop signal')
    }, io)
    await probeStarted
    signals.SIGINT!()
    answer()
    await run
    assert.deepEqual(codes, [0])
    assert.deepEqual(errors, ['[feishu-bridge] SIGINT received, stopping.'])
  })
})

describe('testFeishuConnection', () => {
  it('uses the safe logger when the caller passes none, so a timeout does not print the App Secret', async () => {
    const { http } = createFakeHttp((call) => {
      throw Object.assign(new Error('timeout of 10000ms exceeded'), {
        name: 'AxiosError',
        code: 'ECONNABORTED',
        config: { url: call.url, data: JSON.stringify({ app_id: APP_ID, app_secret: FAKE_SECRET }) }
      })
    })
    const consoleOut: string[] = []
    const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug }
    for (const key of Object.keys(saved) as (keyof typeof saved)[]) {
      console[key] = (...args: unknown[]) => {
        consoleOut.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a) ?? String(a))).join(' '))
      }
    }
    let result
    try {
      result = await testFeishuConnection({ domain: 'feishu', appId: APP_ID, appSecret: FAKE_SECRET, httpInstance: http })
    } finally {
      Object.assign(console, saved)
    }
    assert.equal(result.ok, false)
    const everything = [...consoleOut, result.error ?? ''].join('\n')
    assert.ok(consoleOut.some((l) => l.includes('[lark-sdk]')), everything)
    assert.ok(!everything.includes(FAKE_SECRET), everything)
    assert.ok(!everything.includes('app_secret'), everything)
  })
})
