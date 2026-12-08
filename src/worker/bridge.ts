import { randomUUID } from 'node:crypto'
import type * as Lark from '@larksuiteoapi/node-sdk'
import type { FeishuChatType } from '../shared/types'
import {
  buildConfirmCard,
  buildReplyCard,
  patchCardMessage,
  sendCardReply,
  sendMarkdownBubbleReply,
  sendTextReply
} from './feishu/cardBuilder'
import type { CardActionPayload, CardActionResponse } from './feishu/connection'
import type { ParsedFeishuMessage } from './feishu/messageParser'
import { enrichIncomingMessage } from './feishu/multimodal'
import type { LogStore } from './store/logStore'

export interface AgentRequest {
  text: string
  senderOpenId: string
  chatId: string
  signal: AbortSignal
}

/** Whatever answers a Feishu message. */
export interface AgentResponder {
  name: string
  respond(req: AgentRequest): Promise<string>
}

/** Placeholder until the MausBot adapter is wired in: echoes the message back. */
export const echoResponder: AgentResponder = {
  name: '回显（占位）',
  async respond({ text }) {
    return `（占位回复：还没接入 MausBot）收到：\n\n${text}`
  }
}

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
}

interface TaskContext {
  chatId: string
  chatType: FeishuChatType
  threadId?: string
  replyToMessageId?: string
  senderOpenId: string
  sessionKey: string
  text: string
  voiceTranscript?: string
}

interface PendingConfirm {
  ctx: TaskContext
  createdAt: number
}

const CONFIRM_TTL_MS = 30 * 60_000

export class BridgeService {
  private readonly allowed: Set<string>
  private readonly running = new Map<string, { initiator: string; controller: AbortController }>()
  private readonly pending = new Map<string, PendingConfirm>()
  private readonly enrich: typeof enrichIncomingMessage
  private readonly botKey: string

  constructor(private readonly opts: BridgeServiceOptions) {
    this.allowed = new Set(opts.allowedOpenIds.map((id) => id.trim()).filter(Boolean))
    this.enrich = opts.enrich ?? enrichIncomingMessage
    this.botKey = opts.botKey ?? 'feishu-bridge'
  }

  /** Tasks still running, by session key (tests and shutdown). */
  get activeTasks(): number {
    return this.running.size
  }

  handleMessage = async (client: Lark.Client, msg: ParsedFeishuMessage): Promise<void> => {
    const { logs } = this.opts
    if (!this.allowed.has(msg.senderOpenId)) {
      logs.info('bridge', `Ignored message ${msg.messageId}: sender is not on the allowlist`)
      return
    }
    if (msg.chatType !== 'p2p' && !msg.mentionedBot) return

    const enriched = await this.enrich({ client, botId: this.botKey, msg, logs })
    const text = enriched.promptText.trim()
    const ctx: TaskContext = {
      chatId: msg.chatId,
      chatType: msg.chatType,
      ...(msg.threadId ? { threadId: msg.threadId } : {}),
      replyToMessageId: msg.messageId,
      senderOpenId: msg.senderOpenId,
      sessionKey: `${msg.chatId}:${msg.threadId || msg.messageId}`,
      text,
      ...(enriched.voiceTranscript ? { voiceTranscript: enriched.voiceTranscript } : {})
    }
    if (!text) {
      await this.replyText(client, ctx, '没有读到可以处理的内容。')
      return
    }
    if (this.opts.confirmBeforeSend) {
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
    await this.run(client, ctx)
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
        return { toast: { type: 'success', content: '已停止' } }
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
        void this.run(client, pending.ctx).catch((err) => {
          this.opts.logs.error('bridge', `Confirmed task failed: ${String(err)}`)
        })
        return { toast: { type: 'success', content: '已确认' }, card: { type: 'raw', data: card } }
      }
      case 'followup': {
        if (!this.allowed.has(operator)) {
          return { toast: { type: 'error', content: '你不在这个机器人的允许名单里' } }
        }
        const ctx: TaskContext = {
          chatId: payload.chatId,
          chatType: payload.chatType,
          ...(payload.threadId ? { threadId: payload.threadId } : {}),
          ...(payload.openMessageId ? { replyToMessageId: payload.openMessageId } : {}),
          senderOpenId: operator,
          sessionKey: `${payload.chatId}:${payload.threadId || payload.openMessageId || randomUUID()}`,
          text: payload.prompt
        }
        void this.run(client, ctx).catch((err) => {
          this.opts.logs.error('bridge', `Follow-up task failed: ${String(err)}`)
        })
        return { toast: { type: 'success', content: '已发送追问' } }
      }
    }
  }

  private async run(client: Lark.Client, ctx: TaskContext): Promise<void> {
    const { logs, agent } = this.opts
    if (this.running.has(ctx.sessionKey)) {
      await this.replyText(client, ctx, '上一条还在处理，等它结束或点「停止」后再发。')
      return
    }
    const controller = new AbortController()
    this.running.set(ctx.sessionKey, { initiator: ctx.senderOpenId, controller })
    try {
      const card = (status: 'streaming' | 'done' | 'error' | 'cancelled', body: string) =>
        buildReplyCard({
          title: agent.name,
          body,
          status,
          ...(ctx.voiceTranscript ? { voiceTranscript: ctx.voiceTranscript } : {}),
          ...(status === 'streaming' ? { stopContext: { botId: this.botKey, sessionKey: ctx.sessionKey } } : {})
        })
      const cardId = await sendCardReply(client, {
        chatId: ctx.chatId,
        ...(ctx.replyToMessageId ? { replyToMessageId: ctx.replyToMessageId, replyInThread: true } : {}),
        cardJson: card('streaming', '处理中…')
      })

      let status: 'done' | 'error' | 'cancelled'
      let body: string
      try {
        body = await agent.respond({
          text: ctx.text,
          senderOpenId: ctx.senderOpenId,
          chatId: ctx.chatId,
          signal: controller.signal
        })
        status = controller.signal.aborted ? 'cancelled' : 'done'
        if (status === 'cancelled') body = '已停止。'
      } catch (err) {
        if (controller.signal.aborted) {
          status = 'cancelled'
          body = '已停止。'
        } else {
          logs.error('bridge', `Agent failed for ${ctx.sessionKey}: ${String(err)}`)
          status = 'error'
          body = '处理失败了，请稍后再试。'
        }
      }

      if (cardId) {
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
      this.running.delete(ctx.sessionKey)
    }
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
