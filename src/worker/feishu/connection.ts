import * as Lark from '@larksuiteoapi/node-sdk'
import type { FeishuDomain } from '../../shared/types'
import type { LogStore } from '../store/logStore'
import { MessageDeduper } from './dedupe'
import {
  parseFeishuMessageEvent,
  type ParsedFeishuMessage,
  type RawFeishuMessageEvent
} from './messageParser'
import { resolveLarkDomain } from './testConnection'

export interface FeishuConnectionOptions {
  appId: string
  appSecret: string
  domain: FeishuDomain
  /** The app bot's own open_id, used to detect @mentions. */
  botOpenId?: string
  logs: LogStore
  onMessage: (client: Lark.Client, msg: ParsedFeishuMessage) => Promise<void>
  onStateChange?: (state: 'connected' | 'reconnecting' | 'error', error?: string) => void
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

/** One Feishu / Lark app over the WebSocket long connection. */
export class FeishuConnection {
  readonly client: Lark.Client
  private wsClient?: Lark.WSClient
  private stopped = false
  private readonly deduper = new MessageDeduper()

  constructor(private readonly opts: FeishuConnectionOptions) {
    opts.logs.registerSecret(opts.appSecret)
    this.client = new Lark.Client({
      appId: opts.appId,
      appSecret: opts.appSecret,
      domain: resolveLarkDomain(opts.domain),
      loggerLevel: Lark.LoggerLevel.error
    })
  }

  async start(): Promise<void> {
    const { opts } = this
    // WSClient.start silently returns for malformed IDs instead of firing onError.
    if (!/^cli_[0-9a-fA-F]{16}$/.test(opts.appId)) {
      throw new Error('Invalid App ID format: expected cli_ followed by 16 hexadecimal characters.')
    }
    const markConnected = () => {
      if (this.stopped) return
      opts.logs.info('feishu', `WebSocket connected (${opts.domain})`)
      opts.onStateChange?.('connected')
    }
    this.wsClient = new Lark.WSClient({
      appId: opts.appId,
      appSecret: opts.appSecret,
      domain: resolveLarkDomain(opts.domain),
      loggerLevel: Lark.LoggerLevel.warn,
      httpInstance: wsHttpInstance,
      autoReconnect: true,
      onReady: markConnected,
      onReconnected: markConnected,
      onReconnecting: () => {
        if (!this.stopped) opts.onStateChange?.('reconnecting')
      },
      onError: (err) => {
        if (this.stopped) return
        const message = opts.logs.sanitize(err instanceof Error ? err.message : String(err))
        opts.logs.error('feishu', `WebSocket connection failed: ${message}`)
        opts.onStateChange?.('error', message)
      }
    })

    const eventDispatcher = new Lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (rawData: unknown) => {
        if (this.stopped) return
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
      'im.message.reaction.created_v1': async () => {},
      'im.message.reaction.deleted_v1': async () => {}
    })

    // start() schedules the SDK handshake; onReady / onReconnected prove the socket is open.
    await this.wsClient.start({ eventDispatcher })
  }

  stop(): void {
    this.stopped = true
    try {
      this.wsClient?.close({ force: true })
    } catch {
      // Ignore close errors; callbacks on this connection are now stale.
    }
  }
}
