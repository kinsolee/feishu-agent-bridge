import * as Lark from '@larksuiteoapi/node-sdk'
import type { FeishuChatType, FeishuDomain } from '../../shared/types'
import type { LogStore } from '../store/logStore'
import { MessageDeduper } from './dedupe'
import {
  parseFeishuMessageEvent,
  type ParsedFeishuMessage,
  type RawFeishuMessageEvent
} from './messageParser'
import { createSafeLarkLogger } from './safeLogger'
import { resolveLarkDomain } from './testConnection'

interface CardActionBase {
  operatorOpenId: string
  openMessageId?: string
}

export type CardActionPayload =
  | (CardActionBase & { action: 'approve' | 'reject'; token: string })
  | (CardActionBase & {
      action: 'followup'
      prompt: string
      chatId: string
      chatType: FeishuChatType
      threadId?: string
    })
  | (CardActionBase & { action: 'stop'; sessionKey: string })

export interface CardActionResponse {
  toast?: { type: 'info' | 'success' | 'warning' | 'error'; content: string }
  card?: { type: 'raw'; data: Record<string, unknown> }
}

/** The parts of Lark.WSClient the connection uses; replaceable in tests. */
export interface WsClientLike {
  start(params: { eventDispatcher: Lark.EventDispatcher }): Promise<void>
  close(params?: { force?: boolean }): void
}

export type WsClientParams = ConstructorParameters<typeof Lark.WSClient>[0]

export interface FeishuConnectionOptions {
  appId: string
  appSecret: string
  domain: FeishuDomain
  /** The app bot's own open_id, used to detect @mentions. */
  botOpenId?: string
  logs: LogStore
  onMessage: (client: Lark.Client, msg: ParsedFeishuMessage) => Promise<void>
  onCardAction?: (client: Lark.Client, payload: CardActionPayload) => Promise<CardActionResponse>
  onStateChange?: (state: 'connected' | 'reconnecting' | 'error', error?: string) => void
  /** REST transport override (tests). */
  httpInstance?: Lark.HttpInstance
  /** WebSocket client factory override (tests). */
  createWsClient?: (params: WsClientParams) => WsClientLike
}

// SDK 1.77 reads data.URL before checking the endpoint's error code. Some
// rejected credentials come back without data at all. Keep the code visible
// to the SDK so its terminal-error callback can report the rejected connection.
function normalizeEndpointReply<T>(reply: T): T {
  if (reply && typeof reply === 'object' && 'code' in reply &&
      typeof reply.code === 'number' && reply.code !== 0 &&
      (!('data' in reply) || reply.data == null)) {
    return { ...reply, data: {} }
  }
  return reply
}

const wsHttpInstance: Lark.HttpInstance = Object.create(Lark.defaultHttpInstance)
wsHttpInstance.request = async <T = unknown, R = T, D = unknown>(opts: Lark.HttpRequestOptions<D>): Promise<R> => {
  try {
    // The SDK's response interceptor returns the response body, not the Axios envelope.
    const reply = await Lark.defaultHttpInstance.request<T, R, D>(opts)
    return normalizeEndpointReply(reply as R)
  } catch (err) {
    const response = (err as { response?: { status?: number } } | null)?.response
    if (response?.status === 401 || response?.status === 403) {
      return { code: 514, msg: 'App ID or App Secret was rejected by Feishu / Lark.', data: {} } as R
    }
    throw err
  }
}

const INVALID_ACTION: CardActionResponse = { toast: { type: 'warning', content: '无效的卡片操作' } }

interface RawCardAction {
  operator?: { open_id?: string }
  context?: { open_message_id?: string; open_chat_id?: string }
  action?: { value?: Record<string, unknown> }
}

/** Maps a `card.action.trigger` event to a typed payload; undefined if malformed. */
export function parseCardAction(raw: unknown): CardActionPayload | undefined {
  const evt = raw as RawCardAction | null
  const val = evt?.action?.value
  if (!val || typeof val.action !== 'string') return undefined
  const base: CardActionBase = {
    operatorOpenId: evt?.operator?.open_id ?? '',
    ...(evt?.context?.open_message_id ? { openMessageId: evt.context.open_message_id } : {})
  }
  switch (val.action) {
    case 'approve':
    case 'reject':
      return typeof val.token === 'string' && val.token ? { ...base, action: val.action, token: val.token } : undefined
    case 'stop':
      return typeof val.sessionKey === 'string' && val.sessionKey
        ? { ...base, action: 'stop', sessionKey: val.sessionKey }
        : undefined
    case 'followup': {
      if (typeof val.prompt !== 'string' || !val.prompt.trim()) return undefined
      const chatId = typeof val.chatId === 'string' && val.chatId ? val.chatId : (evt?.context?.open_chat_id ?? '')
      if (!chatId) return undefined
      const chatType: FeishuChatType =
        val.chatType === 'topic' ? 'topic' : val.chatType === 'group' ? 'group' : 'p2p'
      return {
        ...base,
        action: 'followup',
        prompt: val.prompt.trim(),
        chatId,
        chatType,
        ...(typeof val.threadId === 'string' && val.threadId ? { threadId: val.threadId } : {})
      }
    }
    default:
      return undefined
  }
}

/**
 * One Feishu / Lark app over the WebSocket long connection.
 *
 * Each start() opens a new generation; stop() retires it, so callbacks still
 * queued on an old socket are dropped instead of reaching the new session.
 */
export class FeishuConnection {
  readonly client: Lark.Client
  private wsClient?: WsClientLike
  private generation = 0
  private state: 'idle' | 'starting' | 'running' = 'idle'
  private readonly deduper = new MessageDeduper()
  private readonly logger: Lark.Logger
  private pendingStart?: { resolve: () => void; reject: (err: Error) => void }

  constructor(private readonly opts: FeishuConnectionOptions) {
    opts.logs.registerSecret(opts.appSecret)
    this.logger = createSafeLarkLogger(opts.logs)
    this.client = new Lark.Client({
      appId: opts.appId,
      appSecret: opts.appSecret,
      domain: resolveLarkDomain(opts.domain),
      loggerLevel: Lark.LoggerLevel.error,
      logger: this.logger,
      ...(opts.httpInstance ? { httpInstance: opts.httpInstance } : {})
    })
  }

  get running(): boolean {
    return this.state !== 'idle'
  }

  /**
   * Resolves once the long connection is ready (first onReady). Rejects, and
   * leaves the connection idle, on a terminal error such as rejected credentials.
   */
  async start(): Promise<void> {
    const { opts } = this
    if (this.state !== 'idle') throw new Error('Feishu connection is already started; call stop() first.')
    // WSClient.start silently returns for malformed IDs instead of firing onError.
    if (!/^cli_[0-9a-fA-F]{16}$/.test(opts.appId)) {
      throw new Error('Invalid App ID format: expected cli_ followed by 16 hexadecimal characters.')
    }
    const gen = ++this.generation
    this.state = 'starting'
    const current = () => this.generation === gen && this.state !== 'idle'
    const readiness = new Promise<void>((resolve, reject) => {
      this.pendingStart = { resolve, reject }
    })
    readiness.catch(() => {})

    const markConnected = () => {
      if (!current()) return
      opts.logs.info('feishu', `WebSocket connected (${opts.domain})`)
      if (this.state === 'starting') this.state = 'running'
      this.settleStart()
      opts.onStateChange?.('connected')
    }
    const params: WsClientParams = {
      appId: opts.appId,
      appSecret: opts.appSecret,
      domain: resolveLarkDomain(opts.domain),
      loggerLevel: Lark.LoggerLevel.warn,
      logger: this.logger,
      httpInstance: wsHttpInstance,
      autoReconnect: true,
      onReady: markConnected,
      onReconnected: markConnected,
      onReconnecting: () => {
        if (current()) opts.onStateChange?.('reconnecting')
      },
      // The SDK only calls onError for terminal failures (rejected credentials,
      // bad config, reconnects exhausted): it will not retry, so close for good.
      onError: (err) => {
        if (!current()) return
        const message = opts.logs.sanitize(err instanceof Error ? err.message : String(err))
        opts.logs.error('feishu', `WebSocket connection failed: ${message}`)
        this.settleStart(new Error(`Feishu connection failed: ${message}`))
        this.retire()
        opts.onStateChange?.('error', message)
      }
    }
    const wsClient = opts.createWsClient ? opts.createWsClient(params) : new Lark.WSClient(params)
    this.wsClient = wsClient

    const eventDispatcher = new Lark.EventDispatcher({ logger: this.logger }).register({
      'im.message.receive_v1': async (rawData: unknown) => {
        if (!current()) return
        const parsed = parseFeishuMessageEvent(rawData as RawFeishuMessageEvent, opts.botOpenId)
        if (!parsed) return
        if (!this.deduper.markIfNew(parsed.messageId)) {
          opts.logs.info('feishu', `Duplicate message ignored (${parsed.messageId})`)
          return
        }
        // ACK within 3s: business logic runs asynchronously.
        void opts.onMessage(this.client, parsed).catch((err) => {
          opts.logs.error('feishu', `Unhandled error processing message ${parsed.messageId}: ${String(err)}`)
        })
      },
      'card.action.trigger': async (rawData: unknown) => {
        if (!current()) return {}
        const payload = parseCardAction(rawData)
        if (!payload || !opts.onCardAction) return INVALID_ACTION
        try {
          return await opts.onCardAction(this.client, payload)
        } catch (err) {
          opts.logs.error('feishu', `Card action ${payload.action} failed: ${String(err)}`)
          return { toast: { type: 'error', content: '操作失败' } }
        }
      },
      'im.message.reaction.created_v1': async () => {},
      'im.message.reaction.deleted_v1': async () => {}
    })

    try {
      // start() schedules the SDK handshake; onReady / onReconnected prove the socket is open.
      await wsClient.start({ eventDispatcher })
    } catch (err) {
      if (this.generation === gen) this.retire()
      throw err
    }
    await readiness
  }

  stop(): void {
    this.retire()
  }

  private settleStart(err?: Error): void {
    const pending = this.pendingStart
    this.pendingStart = undefined
    if (err) pending?.reject(err)
    else pending?.resolve()
  }

  private retire(): void {
    this.settleStart(new Error('Feishu connection was stopped before it connected.'))
    this.generation++
    this.state = 'idle'
    const ws = this.wsClient
    this.wsClient = undefined
    try {
      ws?.close({ force: true })
    } catch {
      // Ignore close errors; callbacks on this connection are now stale.
    }
  }
}
