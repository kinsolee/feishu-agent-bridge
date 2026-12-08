import type * as Lark from '@larksuiteoapi/node-sdk'
import type { LogStore } from '../store/logStore'

type LogLevel = 'error' | 'warn' | 'info'

const MAX_TEXT = 300

/**
 * Keeps only an error's category and status. The SDK's default logger prints
 * whole Axios errors, and their `config.data` carries the app secret of a
 * token request.
 */
function describe(value: unknown, depth = 0): string {
  if (value == null) return String(value)
  if (typeof value === 'string') return value.slice(0, MAX_TEXT)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    return depth > 0 ? '[...]' : value.map((v) => describe(v, depth + 1)).join(' ')
  }
  if (typeof value !== 'object') return typeof value
  const obj = value as Record<string, unknown>
  const response = obj.response as { status?: unknown; data?: { code?: unknown } } | undefined
  const parts: string[] = []
  const name = typeof obj.name === 'string' ? obj.name : undefined
  if (name) parts.push(name)
  if (typeof obj.code === 'string' || typeof obj.code === 'number') parts.push(`code=${obj.code}`)
  const status = typeof obj.status === 'number' ? obj.status : response?.status
  if (typeof status === 'number') parts.push(`status=${status}`)
  const apiCode = response?.data?.code
  if (typeof apiCode === 'number') parts.push(`feishuCode=${apiCode}`)
  const text = typeof obj.message === 'string' ? obj.message : typeof obj.msg === 'string' ? obj.msg : undefined
  if (text) parts.push(text.slice(0, MAX_TEXT))
  return parts.length > 0 ? parts.join(' ') : '[object]'
}

export function createSafeLarkLogger(logs: LogStore, scope = 'lark-sdk'): Lark.Logger {
  const emit = (level: LogLevel) => (...args: unknown[]) => {
    logs.log(level, scope, args.map((a) => describe(a)).join(' '))
  }
  return {
    error: emit('error'),
    warn: emit('warn'),
    info: emit('info'),
    debug: () => {},
    trace: () => {}
  }
}
