import { randomUUID } from 'node:crypto'
import type * as Lark from '@larksuiteoapi/node-sdk'
import type { FeishuChatType } from '../shared/types'
import {
  buildConfirmCard,
  buildReplyCard,
  patchCardMessage,
  sendCardReply,
  sendMarkdownBubbleReply,
  sendTextReply,
  type SentMessageRef
} from './feishu/cardBuilder'
import type { CardActionPayload, CardActionResponse } from './feishu/connection'
import type { ParsedFeishuMessage } from './feishu/messageParser'
import { enrichIncomingMessage } from './feishu/multimodal'
import type { LogStore } from './store/logStore'

export interface AgentRequest {
  text: string
  senderOpenId: string
  chatId: string
  /** Feishu thread_id of the topic: one topic = one agent conversation. Absent when Feishu returned none. */
  topic?: string
  /** Stable per inbound message, so a redelivered event is not answered twice. */
  sendKey: string
  signal: AbortSignal
}

/** Whatever answers a Feishu message. */
export interface AgentResponder {
  name: string
  respond(req: AgentRequest): Promise<string>
}

/** Thrown by a responder: `message` is shown to the sender on an error card. */
export class AgentReplyError extends Error {}

export interface BridgeServiceOptions {
  logs: LogStore
  /** Feishu open_ids allowed to talk to the bridge; everyone else is ignored. */
  allowedOpenIds: string[]
  agent: AgentResponder
  /** Ask the sender to confirm on a card before the agent runs. */
  confirmBeforeSend?: boolean
  /** Opaque id written into card buttons. */
  botKey?: string
  enrich?: typeof enrichIncomingMessage
  /** True when a Feishu thread already has a conversation: group replies there need no @mention. */
  knownTopic?: (thread: string) => boolean
}

interface TaskContext {
  chatId: string
  chatType: FeishuChatType
  /** Feishu thread the message was sent in. */
  thread?: string
  /** Root of the message's reply chain. */
  rootId?: string
  /** Inbound message (or card) this task answers. */
  sourceId: string
  replyToMessageId?: string
  senderOpenId: string
  sendKey: string
  /** Identifies the running task for the stop button. */
  taskKey: string
  text: string
  voiceTranscript?: string
}

/**
 * A topic with turns in flight. Turns run one after another, so a follow-up
 * sent while the first message is still opening its conversation waits for it.
 */
interface ActiveTopic {
  chatId: string
  /** Known once the message or the bridge's reply landed in a Feishu thread. */
  thread?: string
  /** First message of the topic, for follow-ups that arrive before its thread id is known. */
  rootMessageId: string
  tail: Promise<void>
  turns: number
}

interface Turn {
  topic: ActiveTopic
  /** Resolves when the previous turn in the topic has finished. */
  previous: Promise<void>
  queued: () => boolean
  close: () => void
}

interface PendingConfirm {
  ctx: TaskContext
  createdAt: number
}

const CONFIRM_TTL_MS = 30 * 60_000
const STOPPED_BODY = '已停止等待回复。MausBot 里的任务可能还在继续，结果可以到 MausBot 里查看。'
const SHUTDOWN_NOTICE = '桥正在停止（重启），这条没有送到 MausBot，请稍后重发。'
/** How long a stop waits for the card update before sending the hint as text instead. */
const SHUTDOWN_CARD_UPDATE_MS = 3_000
const CARD_FAILED_NOTICE = '回复卡片没能发出，这条正在处理，结果待核对：处理完会在这个话题里回复；没收到的话请到 MausBot 查看。'
const REPLY_FAILED_NOTICE = '飞书暂时发不出回复，这条没有发给 MausBot，请稍后重发。'
const NO_THREAD_NOTICE = '飞书没有返回话题号，这条没有发给 MausBot，请稍后重发。'
const SHUTDOWN_UNANSWERED_BODY =
  '桥正在停止（重启），没等到 MausBot 的回复。这条可能已经送到 MausBot，请先到 MausBot 查看；没有的话请稍后重发。'

export class BridgeService {
  private readonly allowed: Set<string>
  private readonly running = new Map<string, { initiator: string; controller: AbortController }>()
  private readonly topics = new Set<ActiveTopic>()
  private stopped = false
  private stopRequested!: () => void
  private readonly stopping = new Promise<void>((resolve) => (this.stopRequested = resolve))
  private readonly pending = new Map<string, PendingConfirm>()
  private readonly enrich: typeof enrichIncomingMessage
  private readonly botKey: string

  constructor(private readonly opts: BridgeServiceOptions) {
    this.allowed = new Set(opts.allowedOpenIds.map((id) => id.trim()).filter(Boolean))
    this.enrich = opts.enrich ?? enrichIncomingMessage
    this.botKey = opts.botKey ?? 'feishu-bridge'
  }

  /** Tasks still running, by task key (tests and shutdown). */
  get activeTasks(): number {
    return this.running.size
  }

  /**
   * Cancels every running reply, tells the sender of each message not yet sent that it was dropped,
   * and waits (up to `timeoutMs`) for those replies to go out. The queue lives only in this process.
   */
  async shutdown(timeoutMs = 10_000): Promise<void> {
    this.stopped = true
    this.stopRequested()
    for (const task of this.running.values()) task.controller.abort()
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs)
      timer.unref()
    })
    await Promise.race([Promise.all([...this.topics].map((topic) => topic.tail)), timeout])
    clearTimeout(timer)
  }

  handleMessage = async (client: Lark.Client, msg: ParsedFeishuMessage): Promise<void> => {
    const { logs } = this.opts
    if (!this.allowed.has(msg.senderOpenId)) {
      logs.info('bridge', `Ignored message ${msg.messageId}: sender is not on the allowlist`)
      return
    }
    const thread = msg.feishuThreadId
    const active = this.findTopic(msg.chatId, thread, msg.rootId)
    if (msg.chatType !== 'p2p' && !msg.mentionedBot && !active && !(thread && this.opts.knownTopic?.(thread))) return

    if (this.opts.confirmBeforeSend) {
      const ctx = await this.prepare(client, msg)
      if (!ctx) return
      this.pruneConfirms()
      const token = randomUUID()
      this.pending.set(token, { ctx, createdAt: Date.now() })
      await sendCardReply(client, {
        chatId: ctx.chatId,
        replyToMessageId: msg.messageId,
        replyInThread: true,
        cardJson: this.confirmCard(ctx, token)
      })
      return
    }
    // Join the topic before the (possibly slow) enrich, so a quick follow-up queues behind it.
    const turn = this.openTurn(msg.chatId, thread, msg.rootId, msg.messageId)
    await this.runTurn(client, turn, () => this.prepare(client, msg))
  }

  private async prepare(client: Lark.Client, msg: ParsedFeishuMessage): Promise<TaskContext | undefined> {
    const enriched = await this.enrich({ client, botId: this.botKey, msg, logs: this.opts.logs })
    const text = enriched.promptText.trim()
    const ctx: TaskContext = {
      chatId: msg.chatId,
      chatType: msg.chatType,
      ...(msg.feishuThreadId ? { thread: msg.feishuThreadId } : {}),
      ...(msg.rootId ? { rootId: msg.rootId } : {}),
      sourceId: msg.messageId,
      replyToMessageId: msg.messageId,
      senderOpenId: msg.senderOpenId,
      sendKey: `feishu-${msg.messageId}`,
      taskKey: `${msg.chatId}:${msg.messageId}`,
      text,
      ...(enriched.voiceTranscript ? { voiceTranscript: enriched.voiceTranscript } : {})
    }
    if (!text) {
      await this.replyText(client, ctx, '没有读到可以处理的内容。')
      return undefined
    }
    return ctx
  }

  handleCardAction = async (client: Lark.Client, payload: CardActionPayload): Promise<CardActionResponse> => {
    const operator = payload.operatorOpenId
    switch (payload.action) {
      case 'stop': {
        const task = this.running.get(payload.sessionKey)
        if (!task) return { toast: { type: 'info', content: '任务已经结束了' } }
        if (!operator || task.initiator !== operator) {
          return { toast: { type: 'error', content: '只有发起人可以停止这个任务' } }
        }
        task.controller.abort()
        return { toast: { type: 'success', content: '已停止等待回复' } }
      }
      case 'approve':
      case 'reject': {
        this.pruneConfirms()
        const pending = this.pending.get(payload.token)
        if (!pending) return { toast: { type: 'warning', content: '确认已过期或已处理' } }
        if (!operator || pending.ctx.senderOpenId !== operator) {
          return { toast: { type: 'error', content: '只有发起人可以确认或取消' } }
        }
        this.pending.delete(payload.token)
        const resolved = payload.action === 'approve' ? 'approved' : 'rejected'
        const card = JSON.parse(this.confirmCard(pending.ctx, payload.token, resolved)) as Record<string, unknown>
        if (payload.action === 'reject') {
          return { toast: { type: 'info', content: '已取消' }, card: { type: 'raw', data: card } }
        }
        const { ctx } = pending
        const turn = this.openTurn(ctx.chatId, ctx.thread, ctx.rootId, ctx.sourceId)
        void this.runTurn(client, turn, async () => ctx).catch((err) => {
          this.opts.logs.error('bridge', `Confirmed task failed: ${String(err)}`)
        })
        return { toast: { type: 'success', content: '已确认' }, card: { type: 'raw', data: card } }
      }
      case 'followup': {
        if (!this.allowed.has(operator)) {
          return { toast: { type: 'error', content: '你不在这个机器人的允许名单里' } }
        }
        const sendKey = `feishu-followup-${randomUUID()}`
        const ctx: TaskContext = {
          chatId: payload.chatId,
          chatType: payload.chatType,
          ...(payload.threadId ? { thread: payload.threadId } : {}),
          sourceId: payload.openMessageId || sendKey,
          ...(payload.openMessageId ? { replyToMessageId: payload.openMessageId } : {}),
          senderOpenId: operator,
          sendKey,
          taskKey: `${payload.chatId}:${sendKey}`,
          text: payload.prompt
        }
        const turn = this.openTurn(ctx.chatId, ctx.thread, undefined, ctx.sourceId)
        void this.runTurn(client, turn, async () => ctx).catch((err) => {
          this.opts.logs.error('bridge', `Follow-up task failed: ${String(err)}`)
        })
        return { toast: { type: 'success', content: '已发送追问' } }
      }
    }
  }

  private findTopic(chatId: string, thread?: string, rootId?: string): ActiveTopic | undefined {
    if (!thread) return undefined
    for (const topic of this.topics) {
      if (topic.chatId !== chatId) continue
      if (topic.thread === thread) return topic
      if (!topic.thread && rootId && topic.rootMessageId === rootId) {
        topic.thread = thread
        return topic
      }
    }
    return undefined
  }

  private openTurn(chatId: string, thread: string | undefined, rootId: string | undefined, sourceId: string): Turn {
    let topic = this.findTopic(chatId, thread, rootId)
    if (!topic) {
      topic = { chatId, ...(thread ? { thread } : {}), rootMessageId: sourceId, tail: Promise.resolve(), turns: 0 }
      this.topics.add(topic)
    }
    const previous = topic.tail
    let waiting = topic.turns > 0
    void previous.then(() => (waiting = false))
    let finish!: () => void
    topic.tail = new Promise<void>((resolve) => (finish = resolve))
    topic.turns += 1
    const owner = topic
    return {
      topic,
      previous,
      queued: () => waiting,
      close: () => {
        finish()
        owner.turns -= 1
        if (owner.turns === 0) this.topics.delete(owner)
      }
    }
  }

  private async runTurn(client: Lark.Client, turn: Turn, prepare: () => Promise<TaskContext | undefined>): Promise<void> {
    try {
      const ctx = await prepare()
      if (!ctx) return
      if (turn.queued() && !this.stopped) {
        const queuedNotice = this.replyText(client, ctx, '上一条还在处理，这条已排队，处理完会接着发给 MausBot。').catch((err) => {
          this.opts.logs.error('bridge', `Could not send the queued notice: ${String(err)}`)
        })
        await Promise.race([queuedNotice, this.stopping])
      }
      // On a stop, a queued message is answered at once: it waits neither for its own queued notice
      // nor for the turn ahead to finish its card.
      await Promise.race([turn.previous, this.stopping])
      if (this.stopped) {
        this.opts.logs.info('bridge', `Message ${ctx.sourceId} was not sent: the bridge is stopping.`)
        await this.replyText(client, ctx, SHUTDOWN_NOTICE).catch((err) => {
          this.opts.logs.error('bridge', `Could not send the shutdown notice: ${String(err)}`)
        })
        return
      }
      await this.run(client, ctx, turn.topic)
    } finally {
      await turn.previous
      turn.close()
    }
  }

  private async run(client: Lark.Client, ctx: TaskContext, topic: ActiveTopic): Promise<void> {
    const { logs, agent } = this.opts
    const controller = new AbortController()
    this.running.set(ctx.taskKey, { initiator: ctx.senderOpenId, controller })
    try {
      const card = (status: 'streaming' | 'done' | 'error' | 'cancelled', body: string) =>
        buildReplyCard({
          title: agent.name,
          body,
          status,
          ...(ctx.voiceTranscript ? { voiceTranscript: ctx.voiceTranscript } : {}),
          ...(status === 'streaming' ? { stopContext: { botId: this.botKey, sessionKey: ctx.taskKey } } : {})
        })
      // A card that fails to send is replaced by a plain reply at the end, so it never blocks the answer.
      const cardSent = sendCardReply(client, {
        chatId: ctx.chatId,
        ...(ctx.replyToMessageId ? { replyToMessageId: ctx.replyToMessageId, replyInThread: true } : {}),
        cardJson: card('streaming', '处理中…')
      }).catch((err): SentMessageRef => {
        logs.error('bridge', `Could not send the reply card for ${ctx.taskKey}: ${logs.sanitize(String(err))}`)
        return {}
      })
      await Promise.race([cardSent, this.stopping])
      if (this.stopped) {
        // Nothing has gone to MausBot yet. The hint does not wait for the card; the card catches up if it lands.
        void cardSent.then(async ({ messageId }) => {
          if (messageId) await patchCardMessage(client, messageId, card('cancelled', SHUTDOWN_NOTICE))
        }).catch(() => {})
        await this.replyText(client, ctx, SHUTDOWN_NOTICE).catch((err) => {
          logs.error('bridge', `Could not send the shutdown notice: ${String(err)}`)
        })
        return
      }
      const sent = await cardSent
      const cardId = sent.messageId
      // The reply opened (or joined) the Feishu thread: that thread id is the topic's key from now on.
      if (!topic.thread && sent.threadId) topic.thread = sent.threadId
      // Without the card the topic has no thread id yet, and MausBot needs one to record the topic before
      // it opens a conversation. A text reply opens the thread instead.
      if (!cardId && !topic.thread && ctx.replyToMessageId) {
        const noted = sendTextReply(client, {
          chatId: ctx.chatId,
          replyToMessageId: ctx.replyToMessageId,
          replyInThread: true,
          text: CARD_FAILED_NOTICE
        }).catch((err): undefined => {
          logs.error('bridge', `Could not send the card-failed notice for ${ctx.taskKey}: ${logs.sanitize(String(err))}`)
          return undefined
        })
        const ref = await Promise.race([noted, this.stopping.then(() => undefined)])
        if (this.stopped) {
          await this.replyText(client, ctx, SHUTDOWN_NOTICE).catch((err) => {
            logs.error('bridge', `Could not send the shutdown notice: ${String(err)}`)
          })
          return
        }
        if (!ref?.threadId) {
          // A conversation opened now could never be found again from this topic.
          logs.error(
            'bridge',
            ref
              ? `Message ${ctx.sourceId} was not sent to ${agent.name}: Feishu returned no thread id for the text reply.`
              : `Message ${ctx.sourceId} was not sent to ${agent.name}: Feishu took neither the card nor the text reply.`
          )
          await sendMarkdownBubbleReply(client, {
            chatId: ctx.chatId,
            replyToMessageId: ctx.replyToMessageId,
            replyInThread: true,
            markdown: ref ? NO_THREAD_NOTICE : REPLY_FAILED_NOTICE
          }).catch((err) => {
            logs.error('bridge', `Could not send the not-sent notice for ${ctx.taskKey}: ${logs.sanitize(String(err))}`)
          })
          return
        }
        topic.thread = ref.threadId
      }

      let status: 'done' | 'error' | 'cancelled'
      let body: string
      try {
        const answer = agent.respond({
          text: ctx.text,
          senderOpenId: ctx.senderOpenId,
          chatId: ctx.chatId,
          ...(topic.thread ? { topic: topic.thread } : {}),
          sendKey: ctx.sendKey,
          signal: controller.signal
        })
        // On a stop the hint goes out at once, without waiting for the responder (it may be writing the state file).
        const stopped = this.stopping.then(() => SHUTDOWN_UNANSWERED_BODY)
        answer.catch(() => {})
        body = await Promise.race([answer, stopped])
        status = controller.signal.aborted ? 'cancelled' : 'done'
        if (status === 'cancelled') body = this.stopped ? SHUTDOWN_UNANSWERED_BODY : STOPPED_BODY
      } catch (err) {
        if (controller.signal.aborted) {
          status = 'cancelled'
          body = this.stopped ? SHUTDOWN_UNANSWERED_BODY : STOPPED_BODY
        } else if (err instanceof AgentReplyError) {
          status = 'error'
          body = err.message
        } else {
          logs.error('bridge', `Agent failed for ${ctx.taskKey}: ${String(err)}`)
          status = 'error'
          body = '处理失败了，请稍后再试。'
        }
      }

      if (status === 'cancelled' && this.stopped) {
        await this.shutdownHint(client, ctx, cardId, card(status, body), body)
      } else if (cardId) {
        await patchCardMessage(client, cardId, card(status, body))
      } else {
        await sendMarkdownBubbleReply(client, {
          chatId: ctx.chatId,
          ...(ctx.replyToMessageId ? { replyToMessageId: ctx.replyToMessageId, replyInThread: true } : {}),
          markdown: body,
          ...(ctx.voiceTranscript ? { voiceTranscript: ctx.voiceTranscript } : {})
        })
      }
    } finally {
      this.running.delete(ctx.taskKey)
    }
  }

  /** Puts the resend hint on the card; without a card, or when updating it fails or hangs, replies to the message in text. */
  private async shutdownHint(
    client: Lark.Client,
    ctx: TaskContext,
    cardId: string | undefined,
    cardJson: string,
    body: string
  ): Promise<void> {
    const { logs } = this.opts
    if (cardId) {
      let timer: NodeJS.Timeout | undefined
      const gaveUp = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), SHUTDOWN_CARD_UPDATE_MS)
        timer.unref()
      })
      const patched = patchCardMessage(client, cardId, cardJson).then(
        () => true,
        (err) => {
          logs.error('bridge', `Could not put the shutdown notice on card ${cardId}: ${logs.sanitize(String(err))}`)
          return false
        }
      )
      const ok = await Promise.race([patched, gaveUp])
      clearTimeout(timer)
      if (ok) return
    }
    await this.replyText(client, ctx, body).catch((err) => {
      logs.error('bridge', `Could not send the shutdown notice: ${String(err)}`)
    })
  }

  private async replyText(client: Lark.Client, ctx: TaskContext, text: string): Promise<void> {
    await sendTextReply(client, {
      chatId: ctx.chatId,
      ...(ctx.replyToMessageId ? { replyToMessageId: ctx.replyToMessageId, replyInThread: true } : {}),
      text
    })
  }

  private confirmCard(ctx: TaskContext, token: string, resolved?: 'approved' | 'rejected'): string {
    const preview = ctx.text.length > 160 ? `${ctx.text.slice(0, 160)}…` : ctx.text
    return buildConfirmCard({
      agentName: this.opts.agent.name,
      cwd: '',
      promptPreview: preview,
      token,
      botId: this.botKey,
      ...(resolved ? { resolved } : {})
    })
  }

  private pruneConfirms(): void {
    const cutoff = Date.now() - CONFIRM_TTL_MS
    for (const [token, pending] of this.pending) {
      if (pending.createdAt < cutoff) this.pending.delete(token)
    }
  }
}
