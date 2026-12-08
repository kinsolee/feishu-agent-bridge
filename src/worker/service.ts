import type { TestConnectionResult } from '../shared/types'
import { cliExec, MausBotClient, resolveChiefOfStaff, type MausBotExec } from './agents/mausbot'
import { createMausBotResponder } from './agents/mausbotResponder'
import { BridgeService, type AgentResponder } from './bridge'
import { ConfigError, defaultConfigPath, loadConfig, readCredentials, type BridgeConfig } from './config'
import { FeishuConnection, type FeishuConnectionOptions } from './feishu/connection'
import { createSafeLarkLogger } from './feishu/safeLogger'
import { testFeishuConnection } from './feishu/testConnection'
import { ThreadMap, ThreadMapError, type ThreadMapOptions } from './session/threadMap'
import { LogStore } from './store/logStore'

export class StartupError extends Error {}

export interface StartDeps {
  logs?: LogStore
  /** Settings; read from the config file (FEISHU_BRIDGE_CONFIG or ~/.feishu-bridge/config.json) when absent. */
  config?: BridgeConfig
  /** Replaces the MausBot responder; then no thread map is opened and no bot is resolved. */
  agent?: AgentResponder
  /** Runs openmausbot; defaults to spawning `config.openmausbotPath`. */
  exec?: MausBotExec
  probe?: typeof testFeishuConnection
  createConnection?: (opts: FeishuConnectionOptions) => Pick<FeishuConnection, 'start' | 'stop'>
  /** Aborting it while starting closes the connection and rejects with a StartupError. */
  signal?: AbortSignal
  /** Test hooks for the thread map. */
  threadMapOptions?: ThreadMapOptions
}

export interface RunningBridge {
  service: BridgeService
  botOpenId: string
  /** Settles with a sanitized reason if the connection ends for good after startup. */
  fatal: Promise<string>
  /** Closes the connection, stops running replies and releases the thread map. */
  stop(): Promise<void>
}

async function readSettings(env: NodeJS.ProcessEnv, deps: StartDeps) {
  try {
    const credentials = readCredentials(env)
    const config = deps.config ?? (await loadConfig(defaultConfigPath(env)))
    return { credentials, config }
  } catch (err) {
    if (err instanceof ConfigError) throw new StartupError(err.message)
    throw err
  }
}

async function openMausBot(config: BridgeConfig, deps: StartDeps, logs: LogStore) {
  const threads = new ThreadMap(config.stateFile, deps.threadMapOptions)
  try {
    await threads.load()
  } catch (err) {
    if (err instanceof ThreadMapError) throw new StartupError(err.message)
    throw err
  }
  try {
    const exec = deps.exec ?? cliExec(config.openmausbotPath)
    let bot = config.bot
    let name = config.bot
    if (!bot) {
      const chief = await resolveChiefOfStaff(exec).catch((err: unknown) => {
        throw new StartupError(logs.sanitize(err instanceof Error ? err.message : String(err)))
      })
      bot = chief.id
      name = chief.name
    }
    const client = new MausBotClient({ exec, bot, waitTimeout: config.waitTimeout })
    logs.info('bridge', `Replies come from MausBot bot "${name}"; ${threads.size} known topic(s).`)
    return { threads, agent: createMausBotResponder({ client, threads, logs, name: `MausBot · ${name}` }) }
  } catch (err) {
    await threads.close()
    throw err
  }
}

export async function startBridge(env: NodeJS.ProcessEnv, deps: StartDeps = {}): Promise<RunningBridge> {
  const logs = deps.logs ?? new LogStore()
  const { credentials, config } = await readSettings(env, deps)
  logs.registerSecret(credentials.appSecret)

  const mausbot = deps.agent ? undefined : await openMausBot(config, deps, logs)
  const agent = deps.agent ?? mausbot!.agent
  const threads = mausbot?.threads
  const knownTopic = mausbot ? (thread: string) => mausbot.agent.hasTopic(thread) : undefined
  try {
    return await connect(env, deps, logs, credentials, config, agent, threads, knownTopic)
  } catch (err) {
    await threads?.close()
    throw err
  }
}

async function connect(
  env: NodeJS.ProcessEnv,
  deps: StartDeps,
  logs: LogStore,
  credentials: { appId: string; appSecret: string },
  config: BridgeConfig,
  agent: AgentResponder,
  threads: ThreadMap | undefined,
  knownTopic: ((thread: string) => boolean) | undefined
): Promise<RunningBridge> {
  const probe = deps.probe ?? testFeishuConnection
  let probed: TestConnectionResult
  try {
    probed = await probe({
      domain: config.domain,
      appId: credentials.appId,
      appSecret: credentials.appSecret,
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

  if (config.allowedOpenIds.length === 0) {
    logs.warn('bridge', '"allowedOpenIds" in the config is empty: every message will be ignored.')
  }
  const service = new BridgeService({
    logs,
    allowedOpenIds: config.allowedOpenIds,
    agent,
    confirmBeforeSend: env.FEISHU_BRIDGE_CONFIRM === '1',
    botKey: credentials.appId,
    ...(knownTopic ? { knownTopic } : {})
  })
  let reportFatal!: (reason: string) => void
  const fatal = new Promise<string>((resolve) => (reportFatal = resolve))
  const connOpts: FeishuConnectionOptions = {
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    domain: config.domain,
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
  logs.info('bridge', `Started for bot ${probed.botOpenId}; ${config.allowedOpenIds.length} allowed sender(s).`)
  return {
    service,
    botOpenId: probed.botOpenId,
    fatal,
    stop: async () => {
      connection.stop()
      const deadline = Date.now() + STOP_TIMEOUT_MS
      await service.shutdown(STOP_TIMEOUT_MS)
      if (threads && !(await settlesWithin(threads.close(), deadline - Date.now()))) {
        logs.warn('bridge', 'The state file was still being written when the stop time limit ran out; stopping anyway.')
      }
    }
  }
}

/** Covers the resend hints and the last state file write together. */
const STOP_TIMEOUT_MS = 10_000

async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, ms))
    timer.unref()
  })
  try {
    return await Promise.race([work.then(() => true), timeout])
  } finally {
    clearTimeout(timer)
  }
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
    if (!bridge) return io.exit(code)
    void bridge.stop().finally(() => io.exit(code))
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
