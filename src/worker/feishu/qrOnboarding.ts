import { randomUUID } from 'node:crypto'
import * as Lark from '@larksuiteoapi/node-sdk'
import QRCode from 'qrcode'
import type {
  FeishuDomain,
  QrAuthStartInput,
  QrAuthStartResult,
  QrAuthUpdateEvent
} from '../../shared/types'
import type { LogStore } from '../store/logStore'
import { testFeishuConnection } from './testConnection'

export class QrOnboardingManager {
  private readonly sessions = new Map<string, AbortController>()
  private readonly logs: LogStore
  private readonly emitUpdate: (event: QrAuthUpdateEvent) => void

  constructor(logs: LogStore, emitUpdate: (event: QrAuthUpdateEvent) => void) {
    this.logs = logs
    this.emitUpdate = emitUpdate
  }

  async start(input: QrAuthStartInput): Promise<QrAuthStartResult> {
    const sessionId = randomUUID()
    const controller = new AbortController()
    this.sessions.set(sessionId, controller)

    const accountDomain =
      input.domain === 'lark' ? 'accounts.larksuite.com' : 'accounts.feishu.cn'

    return new Promise<QrAuthStartResult>((resolve, reject) => {
      let qrResolved = false

      const regPromise = Lark.registerApp({
        domain: accountDomain,
        larkDomain: 'accounts.larksuite.com',
        source: 'feishu-agent-bridge',
        signal: controller.signal,
        appPreset: {
          name: input.botName?.trim() || 'MausBot Bridge ({user})',
          desc: 'Connect Feishu / Lark messages to MausBot'
        },
        addons: {
          scopes: {
            tenant: [
              'im:message',
              'im:message.p2p_msg:readonly',
              'im:message.group_at_msg:readonly',
              'im:message:send_as_bot',
              'im:resource',
              'cardkit:card:write',
              'speech_to_text:speech'
            ]
          },
          events: {
            items: {
              tenant: ['im.message.receive_v1']
            }
          },
          callbacks: {
            items: ['card.action.trigger']
          }
        },
        onQRCodeReady: async ({ url, expireIn }) => {
          try {
            const qrDataUri = await QRCode.toDataURL(url, {
              width: 240,
              margin: 1,
              errorCorrectionLevel: 'M'
            })
            qrResolved = true
            resolve({
              sessionId,
              authUrl: url,
              qrDataUri,
              expireIn
            })
          } catch (err) {
            qrResolved = true
            reject(err)
          }
        },
        onStatusChange: (info) => {
          this.emitUpdate({
            sessionId,
            status: info.status
          })
        }
      })

      regPromise
        .then(async (res) => {
          this.sessions.delete(sessionId)
          this.logs.registerSecret(res.client_secret)
          const finalDomain: FeishuDomain =
            res.user_info?.tenant_brand === 'lark' ? 'lark' : input.domain

          this.logs.info(
            'feishu',
            `QR bot registration succeeded: App ID ${res.client_id} (${finalDomain})`
          )

          const botCheck = await testFeishuConnection({
            domain: finalDomain,
            appId: res.client_id,
            appSecret: res.client_secret
          }).catch(() => null)

          this.emitUpdate({
            sessionId,
            status: 'success',
            domain: finalDomain,
            appId: res.client_id,
            appSecret: res.client_secret,
            ...(res.user_info?.open_id ? { userOpenId: res.user_info.open_id } : {}),
            ...(botCheck?.botName ? { botName: botCheck.botName } : {}),
            ...(botCheck?.botOpenId ? { botOpenId: botCheck.botOpenId } : {}),
            ...(botCheck?.avatarDataUri ? { avatarDataUri: botCheck.avatarDataUri } : {})
          })
        })
        .catch((err) => {
          this.sessions.delete(sessionId)
          const msg = err instanceof Error ? err.message : String(err)
          if (!qrResolved) {
            reject(err)
            return
          }
          if (controller.signal.aborted || msg.includes('abort')) {
            return
          }
          this.logs.warn('feishu', `QR bot registration ended: ${msg}`)
          this.emitUpdate({
            sessionId,
            status: 'error',
            error: msg
          })
        })
    })
  }

  cancel(sessionId: string): void {
    const ctrl = this.sessions.get(sessionId)
    if (ctrl) {
      ctrl.abort()
      this.sessions.delete(sessionId)
    }
  }

  cancelAll(): void {
    for (const ctrl of this.sessions.values()) {
      ctrl.abort()
    }
    this.sessions.clear()
  }
}
