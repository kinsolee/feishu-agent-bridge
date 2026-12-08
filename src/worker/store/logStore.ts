import { randomUUID } from 'node:crypto'
import type { LogEntry, LogLevel } from '../../shared/types'

const MAX_LOGS = 300

export class LogStore {
  private entries: LogEntry[] = []
  private sensitiveValues = new Set<string>()
  private readonly sink: (line: string) => void

  constructor(sink: (line: string) => void = (line) => console.error(line)) {
    this.sink = sink
  }

  registerSecret(secret: string | null | undefined): void {
    if (secret && secret.trim().length >= 6) {
      this.sensitiveValues.add(secret.trim())
    }
  }

  sanitize(input: string): string {
    let out = input
    for (const secret of this.sensitiveValues) {
      if (secret.length >= 6 && out.includes(secret)) {
        out = out.split(secret).join('***REDACTED***')
      }
    }
    // Redact common bearer/token/secret patterns
    out = out.replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1***REDACTED***')
    out = out.replace(/(app_secret["']?\s*[:=]\s*["']?)[^"',\s}]+/gi, '$1***REDACTED***')
    out = out.replace(/(tenant_access_token["']?\s*[:=]\s*["']?)[^"',\s}]+/gi, '$1***REDACTED***')
    return out
  }

  log(level: LogLevel, scope: string, message: string, botId?: string): LogEntry {
    const cleanMsg = this.sanitize(message)
    const entry: LogEntry = {
      id: randomUUID(),
      timestamp: Date.now(),
      level,
      ...(botId ? { botId } : {}),
      scope,
      message: cleanMsg
    }
    this.entries.push(entry)
    if (this.entries.length > MAX_LOGS) {
      this.entries.splice(0, this.entries.length - MAX_LOGS)
    }

    const prefix = botId ? `[${level.toUpperCase()}][${scope}][${botId.slice(0, 8)}]` : `[${level.toUpperCase()}][${scope}]`
    this.sink(`${new Date(entry.timestamp).toISOString()} ${prefix} ${cleanMsg}`)
    return entry
  }

  info(scope: string, message: string, botId?: string): LogEntry {
    return this.log('info', scope, message, botId)
  }

  warn(scope: string, message: string, botId?: string): LogEntry {
    return this.log('warn', scope, message, botId)
  }

  error(scope: string, message: string, botId?: string): LogEntry {
    return this.log('error', scope, message, botId)
  }

  list(botId?: string): LogEntry[] {
    if (!botId) return [...this.entries]
    return this.entries.filter((e) => !e.botId || e.botId === botId)
  }

  clear(botId?: string): void {
    if (!botId) {
      this.entries = []
    } else {
      this.entries = this.entries.filter((e) => e.botId !== botId)
    }
  }
}
