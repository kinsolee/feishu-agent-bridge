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
  /** Aborting it while starting closes the connection and rejects with a StartupError. */
  signal?: AbortSignal
}

export interface RunningBridge {
  service: BridgeService
  botOpenId: string
  /** Settles with a sanitized reason if the connection ends for good after startup. */
  fatal: Promise<string>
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
  if (deps.signal?.aborted) throw new StartupError('Stopped before connecting to Feishu.')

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
  let reportFatal!: (reason: string) => void
  const fatal = new Promise<string>((resolve) => (reportFatal = resolve))
  const connOpts: FeishuConnectionOptions = {
    appId: settings.appId,
    appSecret: settings.appSecret,
    domain: settings.domain,
    botOpenId: probed.botOpenId,
    logs,
    onMessage: service.handleMessage,
    onCardAction: service.handleCardAction,
    onStateChange: (state, error) => {
      if (state === 'reconnecting') logs.warn('bridge', 'Feishu connection dropped; reconnecting.')
      if (state === 'error') reportFatal(logs.sanitize(error ?? 'unknown error'))
    }
  }
  const connection = deps.createConnection ? deps.createConnection(connOpts) : new FeishuConnection(connOpts)
  deps.signal?.addEventListener('abort', () => connection.stop(), { once: true })
  try {
    await connection.start()
  } catch (err) {
    connection.stop()
    const reason = err instanceof Error ? err.message : String(err)
    throw new StartupError(logs.sanitize(reason))
  }
  if (deps.signal?.aborted) {
    connection.stop()
    throw new StartupError('Stopped before startup finished.')
  }
  logs.info('bridge', `Started for bot ${probed.botOpenId}; ${settings.allowedOpenIds.length} allowed sender(s).`)
  return { service, botOpenId: probed.botOpenId, fatal, stop: () => connection.stop() }
}

export interface ProcessIo {
  exit(code: number): void
  error(line: string): void
  onSignal(signal: 'SIGINT' | 'SIGTERM', handler: () => void): void
}

/**
 * The process lifecycle behind `npm start`: exit 1 if startup fails or the
 * connection later ends for good, so launchd sees a failure; exit 0 on a signal,
 * including one that arrives while still connecting.
 */
export async function runService(env: NodeJS.ProcessEnv, deps: StartDeps, io: ProcessIo): Promise<void> {
  const stopping = new AbortController()
  let bridge: RunningBridge | undefined
  let done = false
  const finish = (code: number, line: string) => {
    if (done) return
    done = true
    io.error(line)
    bridge?.stop()
    io.exit(code)
  }
  const onStop = (signal: 'SIGINT' | 'SIGTERM') => () => {
    stopping.abort()
    finish(0, `[feishu-bridge] ${signal} received, stopping.`)
  }
  io.onSignal('SIGINT', onStop('SIGINT'))
  io.onSignal('SIGTERM', onStop('SIGTERM'))
  try {
    bridge = await startBridge(env, { ...deps, signal: stopping.signal })
  } catch (err) {
    if (done) return
    finish(
      1,
      err instanceof StartupError
        ? `[feishu-bridge] ${err.message}`
        : `[feishu-bridge] Unexpected startup error (${err instanceof Error ? err.name : typeof err}).`
    )
    return
  }
  void bridge.fatal.then((reason) => finish(1, `[feishu-bridge] Feishu connection ended: ${reason}`))
}
