import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export type FeishuDomainName = 'feishu' | 'lark'

export interface BridgeConfig {
  /** MausBot bot name or id. Empty means the workspace's Chief of Staff. */
  bot: string
  /** Feishu open_ids allowed to talk to the bridge; everyone else is ignored. */
  allowedOpenIds: string[]
  openmausbotPath: string
  /** `openmausbot wait --timeout` value. */
  waitTimeout: string
  /** Where the Feishu topic → MausBot conversation map is stored. */
  stateFile: string
  domain: FeishuDomainName
}

export interface FeishuCredentials {
  appId: string
  appSecret: string
}

export class ConfigError extends Error {}

const SECRET_KEYS = ['appId', 'appSecret', 'app_id', 'app_secret', 'FEISHU_APP_ID', 'FEISHU_APP_SECRET']

export function defaultConfigDir(): string {
  return path.join(os.homedir(), '.feishu-bridge')
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.FEISHU_BRIDGE_CONFIG?.trim() || path.join(defaultConfigDir(), 'config.json')
}

function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p
}

export function parseConfig(raw: unknown, baseDir: string): BridgeConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('Config must be a JSON object.')
  }
  const obj = raw as Record<string, unknown>
  const leaked = SECRET_KEYS.filter((k) => k in obj)
  if (leaked.length > 0) {
    throw new ConfigError(
      `Config must not contain Feishu credentials (${leaked.join(', ')}); set FEISHU_APP_ID / FEISHU_APP_SECRET in the environment instead.`
    )
  }
  const str = (key: string, fallback: string): string => {
    const value = obj[key]
    if (value === undefined || value === null) return fallback
    if (typeof value !== 'string') throw new ConfigError(`"${key}" must be a string.`)
    return value.trim() || fallback
  }
  const allowed = obj.allowedOpenIds ?? []
  if (!Array.isArray(allowed) || allowed.some((v) => typeof v !== 'string')) {
    throw new ConfigError('"allowedOpenIds" must be an array of strings.')
  }
  const domain = str('domain', 'feishu')
  if (domain !== 'feishu' && domain !== 'lark') {
    throw new ConfigError('"domain" must be "feishu" or "lark".')
  }
  const stateFile = expandHome(str('stateFile', path.join(defaultConfigDir(), 'threads.json')))
  return {
    bot: str('bot', ''),
    allowedOpenIds: [...new Set((allowed as string[]).map((v) => v.trim()).filter(Boolean))],
    openmausbotPath: expandHome(str('openmausbotPath', 'openmausbot')),
    waitTimeout: str('waitTimeout', '30m'),
    stateFile: path.resolve(baseDir, stateFile),
    domain
  }
}

export async function loadConfig(file: string): Promise<BridgeConfig> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ConfigError(`Config file not found: ${file}`)
    }
    throw err
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    // The parser's message quotes file content, which may include a pasted credential.
    throw new ConfigError(`Config file is not valid JSON: ${file}`)
  }
  return parseConfig(raw, path.dirname(file))
}

export function readCredentials(env: NodeJS.ProcessEnv = process.env): FeishuCredentials {
  const appId = env.FEISHU_APP_ID?.trim() ?? ''
  const appSecret = env.FEISHU_APP_SECRET?.trim() ?? ''
  const missing = [!appId && 'FEISHU_APP_ID', !appSecret && 'FEISHU_APP_SECRET'].filter(Boolean)
  if (missing.length > 0) {
    throw new ConfigError(`Missing environment variable(s): ${missing.join(', ')}`)
  }
  return { appId, appSecret }
}
