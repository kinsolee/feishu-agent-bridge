import * as Lark from '@larksuiteoapi/node-sdk'
import type { FeishuDomain, TestConnectionResult } from '../../shared/types'
import { LogStore } from '../store/logStore'
import { cacheBotIdentity } from './avatarCache'
import { createSafeLarkLogger } from './safeLogger'

export function resolveLarkDomain(domain: FeishuDomain): Lark.Domain {
  return domain === 'lark' ? Lark.Domain.Lark : Lark.Domain.Feishu
}

interface BotInfoResponse {
  code?: number
  msg?: string
  bot?: {
    app_name?: string
    avatar_url?: string
    open_id?: string
    activate_status?: number
  }
}

/**
 * Fetches an avatar URL from Feishu CDN inside the worker and encodes it as a
 * base64 data URI so the network-isolated panel frame can render it safely.
 */
export async function fetchImageAsDataUri(url: string): Promise<string | undefined> {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined
    const res = await fetch(parsed, { signal: AbortSignal.timeout(6000), redirect: 'error' })
    if (!res.body) return undefined
    const reader = res.body.getReader()
    try {
      const type = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
      if (!res.ok || !type || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(type)) return undefined
      const chunks: Uint8Array[] = []
      let size = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.length
        if (size > 155_000) return undefined
        chunks.push(value)
      }
      return size ? `data:${type};base64,${Buffer.concat(chunks).toString('base64')}` : undefined
    } finally {
      await reader.cancel()
    }
  } catch {
    return undefined
  }
}

export async function testFeishuConnection(params: {
  domain: FeishuDomain
  appId: string
  appSecret: string
  /** Defaults to the safe logger: the SDK's own logger prints request bodies, App Secret included. */
  logger?: Lark.Logger
  /** REST transport override (tests). */
  httpInstance?: Lark.HttpInstance
}): Promise<TestConnectionResult> {
  const logs = new LogStore()
  logs.registerSecret(params.appSecret)
  try {
    const client = new Lark.Client({
      appId: params.appId,
      appSecret: params.appSecret,
      domain: resolveLarkDomain(params.domain),
      loggerLevel: Lark.LoggerLevel.error,
      logger: params.logger ?? createSafeLarkLogger(logs),
      ...(params.httpInstance ? { httpInstance: params.httpInstance } : {})
    })

    const res = (await client.request({
      method: 'GET',
      url: '/open-apis/bot/v3/info'
    })) as BotInfoResponse

    if (typeof res?.code === 'number' && res.code !== 0) {
      return {
        ok: false,
        error: `Feishu API error (${res.code}): ${res.msg || 'Unknown error'}`
      }
    }

    const bot = res?.bot
    if (!bot) {
      return {
        ok: false,
        error: 'Bot info missing. Please ensure the Bot capability is enabled on this app.'
      }
    }

    const avatarDataUri = bot.avatar_url
      ? await fetchImageAsDataUri(bot.avatar_url)
      : undefined

    cacheBotIdentity(params.appId, {
      avatarDataUri,
      botOpenId: bot.open_id,
      botName: bot.app_name
    })

    return {
      ok: true,
      botName: bot.app_name || params.appId,
      botOpenId: bot.open_id,
      avatarDataUri,
      activateStatus: bot.activate_status
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      error: logs.sanitize(message)
    }
  }
}
