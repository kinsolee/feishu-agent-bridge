import { randomUUID } from 'node:crypto'
import type * as Lark from '@larksuiteoapi/node-sdk'
import type { WsClientLike, WsClientParams } from '../../src/worker/feishu/connection.ts'

export const APP_ID = 'cli_0123456789abcdef'
export const FAKE_SECRET = 'FAKE-SECRET-abcdef123456'
export const BOT_OPEN_ID = 'ou_bot_1'

function envelope(eventType: string, event: unknown): unknown {
  return {
    schema: '2.0',
    header: {
      event_id: randomUUID(),
      event_type: eventType,
      create_time: String(Date.now()),
      token: '',
      app_id: APP_ID,
      tenant_key: 'tenant_1'
    },
    event
  }
}

export function textMessage(params: {
  messageId: string
  senderOpenId: string
  text: string
  chatId?: string
  chatType?: 'p2p' | 'group'
  mentionBot?: boolean
  /** Root message of the reply chain (quote replies have one without a thread). */
  rootId?: string
  /** Feishu thread (topic) the message was sent in. */
  threadId?: string
}): unknown {
  const chatType = params.chatType ?? 'group'
  return envelope('im.message.receive_v1', {
    sender: { sender_type: 'user', sender_id: { open_id: params.senderOpenId } },
    message: {
      message_id: params.messageId,
      ...(params.rootId ? { root_id: params.rootId, parent_id: params.rootId } : {}),
      ...(params.threadId ? { thread_id: params.threadId } : {}),
      chat_id: params.chatId ?? 'oc_1',
      chat_type: chatType,
      message_type: 'text',
      content: JSON.stringify({ text: params.mentionBot ? `@_user_1 ${params.text}` : params.text }),
      ...(params.mentionBot
        ? { mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'Bridge' }] }
        : {})
    }
  })
}

export function cardAction(operatorOpenId: string, value: Record<string, unknown>): unknown {
  return envelope('card.action.trigger', {
    operator: { open_id: operatorOpenId },
    context: { open_message_id: 'om_card_1', open_chat_id: 'oc_1' },
    action: { value }
  })
}

export interface FakeWs {
  params: WsClientParams
  dispatcher?: Lark.EventDispatcher
  closed: boolean
  /** Deliver an event the way the long connection would. */
  deliver(data: unknown): Promise<unknown>
}

export function createFakeWsFactory(
  opts: {
    failStart?: () => boolean
    /** Runs once the socket "connects"; defaults to calling onReady like the SDK. */
    afterStart?: (params: WsClientParams) => void
  } = {}
) {
  const sockets: FakeWs[] = []
  const factory = (params: WsClientParams): WsClientLike => {
    const ws: FakeWs = {
      params,
      closed: false,
      async deliver(data) {
        if (!ws.dispatcher) throw new Error('not started')
        return ws.dispatcher.invoke(data, { needCheck: false })
      }
    }
    sockets.push(ws)
    return {
      async start({ eventDispatcher }) {
        if (opts.failStart?.()) throw new Error('handshake failed')
        ws.dispatcher = eventDispatcher
        setTimeout(() => (opts.afterStart ?? ((p) => p.onReady?.()))(params), 0)
      },
      close() {
        ws.closed = true
      }
    }
  }
  return { factory, sockets }
}

export interface SentMessage {
  kind: 'reply' | 'create' | 'patch'
  messageId?: string
  msgType?: string
  content: string
  replyInThread?: boolean
}

/** A Lark.Client stand-in that records every send / patch. */
export function createFakeClient() {
  const sent: SentMessage[] = []
  let next = 0
  const client = {
    im: {
      v1: {
        message: {
          async reply(req: { path: { message_id: string }; data: { msg_type: string; content: string; reply_in_thread?: boolean } }) {
            sent.push({
              kind: 'reply',
              messageId: req.path.message_id,
              msgType: req.data.msg_type,
              content: req.data.content,
              ...(req.data.reply_in_thread ? { replyInThread: true } : {})
            })
            return {
              data: {
                message_id: `om_out_${++next}`,
                ...(req.data.reply_in_thread ? { thread_id: `omt_${req.path.message_id}` } : {})
              }
            }
          },
          async create(req: { data: { msg_type: string; content: string } }) {
            sent.push({ kind: 'create', msgType: req.data.msg_type, content: req.data.content })
            return { data: { message_id: `om_out_${++next}` } }
          },
          async patch(req: { path: { message_id: string }; data: { content: string } }) {
            sent.push({ kind: 'patch', messageId: req.path.message_id, content: req.data.content })
            return { data: {} }
          }
        }
      }
    }
  }
  return { client: client as unknown as Lark.Client, sent }
}

export interface HttpCall {
  method: string
  url: string
  data: unknown
}

/**
 * A Lark.HttpInstance stand-in for the REST client: `handle` returns the
 * response body (the SDK's interceptor unwraps Axios envelopes) or throws.
 */
export function createFakeHttp(handle: (call: HttpCall) => unknown) {
  const calls: HttpCall[] = []
  const request = async (opts: { method?: string; url?: string; data?: unknown }) => {
    const call = { method: (opts.method ?? 'get').toLowerCase(), url: opts.url ?? '', data: opts.data }
    calls.push(call)
    return handle(call)
  }
  const http: Record<string, unknown> = { request }
  for (const method of ['get', 'delete', 'head', 'options']) {
    http[method] = (url: string, opts?: Record<string, unknown>) => request({ ...opts, url, method })
  }
  for (const method of ['post', 'put', 'patch']) {
    http[method] = (url: string, data?: unknown, opts?: Record<string, unknown>) =>
      request({ ...opts, url, method, data })
  }
  return { http: http as unknown as Lark.HttpInstance, calls }
}

/** Waits until `check` passes or fails after ~2s. */
export async function eventually(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`Timed out waiting for: ${label}`)
}
