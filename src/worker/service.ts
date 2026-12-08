import type { FeishuDomain, TestConnectionResult } from '../shared/types'
import { BridgeService, echoResponder, type AgentResponder } from './bridge'
import { FeishuConnection, type FeishuConnectionOptions } from './feishu/connection'
import { createSafeLarkLogger } from './feishu/safeLogger'
import { testFeishuConnection } from './feishu/testConnection'
import { LogStore } from './store/logStore'

export class StartupError extends Error {}

export interface ServiceSettings {
  appId: string
  appSecret: string
  domain: FeishuDomain
  allowedOpenIds: string[]
  confirmBeforeSend: boolean
}

/** Credentials and settings come only from the environment; nothing is read from disk. */
export function readServiceSettings(env: NodeJS.ProcessEnv): ServiceSettings {
  const appId = env.FEISHU_APP_ID?.trim() ?? ''
  const appSecret = env.FEISHU_APP_SECRET?.trim() ?? ''
  const missing = [!appId && 'FEISHU_APP_ID', !appSecret && 'FEISHU_APP_SECRET'].filter(Boolean)
  if (missing.length > 0) {
    throw new StartupError(`Missing ${missing.join(' and ')} in the environment.`)
  }
  const domain = env.FEISHU_DOMAIN?.trim() || 'feishu'
  if (domain !== 'feishu' && domain !== 'lark') {
    throw new StartupError('FEISHU_DOMAIN must be "feishu" or "lark".')
  }
  const allowedOpenIds = [
    ...new Set((env.FEISHU_BRIDGE_ALLOWED_OPEN_IDS ?? '').split(',').map((v) => v.trim()).filter(Boolean))
  ]
  return { appId, appSecret, domain, allowedOpenIds, confirmBeforeSend: env.FEISHU_BRIDGE_CONFIRM === '1' }
}

export interface StartDeps {
  logs?: LogStore
  agent?: AgentResponder
  probe?: typeof testFeishuConnection
  createConnection?: (opts: FeishuConnectionOptions) => Pick<FeishuConnection, 'start' | 'stop'>
}

export interface RunningBridge {
  service: BridgeService
  botOpenId: string
  stop(): void
}

export async function startBridge(env: NodeJS.ProcessEnv, deps: StartDeps = {}): Promise<RunningBridge> {
  const logs = deps.logs ?? new LogStore()
  const settings = readServiceSettings(env)
  logs.registerSecret(settings.appSecret)

  const probe = deps.probe ?? testFeishuConnection
  let probed: TestConnectionResult
  try {
    probed = await probe({
      domain: settings.domain,
      appId: settings.appId,
      appSecret: settings.appSecret,
      logger: createSafeLarkLogger(logs)
    })
  } catch (err) {
    probed = { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  if (!probed.ok || !probed.botOpenId) {
    throw new StartupError(
      `Could not read the bot's identity from Feishu: ${logs.sanitize(probed.error ?? 'no bot open_id returned')}`
    )
  }

  if (settings.allowedOpenIds.length === 0) {
    logs.warn('bridge', 'FEISHU_BRIDGE_ALLOWED_OPEN_IDS is empty: every message will be ignored.')
  }
  const service = new BridgeService({
    logs,
    allowedOpenIds: settings.allowedOpenIds,
    agent: deps.agent ?? echoResponder,
    confirmBeforeSend: settings.confirmBeforeSend,
    botKey: settings.appId
  })
  const connOpts: FeishuConnectionOptions = {
    appId: settings.appId,
    appSecret: settings.appSecret,
    domain: settings.domain,
    botOpenId: probed.botOpenId,
    logs,
    onMessage: service.handleMessage,
    onCardAction: service.handleCardAction
  }
  const connection = deps.createConnection ? deps.createConnection(connOpts) : new FeishuConnection(connOpts)
  await connection.start()
  logs.info('bridge', `Started for bot ${probed.botOpenId}; ${settings.allowedOpenIds.length} allowed sender(s).`)
  return { service, botOpenId: probed.botOpenId, stop: () => connection.stop() }
}
