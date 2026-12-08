import { createHash } from 'node:crypto'
import { spawnCli } from './cliRunner'

export interface ExecResult {
  exitCode: number | null
  stdout: string
  stderr: string
}

export type MausBotExec = (args: string[], stdinText?: string, signal?: AbortSignal) => Promise<ExecResult>

/** Exit codes documented by `openmausbot help run` (wait shares them). */
export const MAUSBOT_EXIT = {
  done: 0,
  failed: 1,
  usage: 2,
  needsInput: 3,
  timedOut: 4
} as const

export interface BotReply {
  id: string
  at: number
  text: string
}

export type ReplyOutcome =
  | { kind: 'replied'; threadId: string; replies: BotReply[] }
  | { kind: 'needs-approval'; threadId: string }
  | {
      kind: 'failed'
      threadId?: string
      stage: 'send' | 'wait' | 'messages'
      exitCode: number | null
      detail: string
      /** errno code when the CLI could not be started at all (ENOENT, EACCES, ...). */
      startError?: string
    }

/** The CLI process could not be started; `message` says what to fix. */
export class MausBotStartError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

export function describeStartError(binaryPath: string, err: unknown): MausBotStartError {
  const code = (err as NodeJS.ErrnoException | null)?.code ?? 'UNKNOWN'
  const where = JSON.stringify(binaryPath)
  switch (code) {
    case 'ENOENT':
      return new MausBotStartError(
        code,
        `openmausbot was not found at ${where}; install it or set "openmausbotPath" in the bridge config.`
      )
    case 'EACCES':
    case 'EPERM':
      return new MausBotStartError(
        code,
        `openmausbot at ${where} is not executable; check its permissions (chmod +x) or set "openmausbotPath".`
      )
    default:
      return new MausBotStartError(code, `openmausbot at ${where} could not be started (${code}).`)
  }
}

export interface MausBotClientOptions {
  exec: MausBotExec
  /** Bot name or id passed to `openmausbot send`. */
  bot: string
  /** Value for `wait --timeout`, e.g. `30m`. */
  waitTimeout?: string
}

interface RawMessage {
  id?: unknown
  at?: unknown
  role?: unknown
  kind?: unknown
  text?: unknown
  from?: { botId?: unknown } | null
}

export function cliExec(binaryPath: string, timeoutMs = 45 * 60_000): MausBotExec {
  return async (args, stdinText, signal) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const onAbort = () => controller.abort()
    if (signal?.aborted) controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const res = await spawnCli({
        binaryPath,
        args,
        signal: controller.signal,
        ...(stdinText !== undefined ? { stdinText } : {})
      })
      return { exitCode: res.aborted ? null : res.exitCode, stdout: res.stdout, stderr: res.stderr }
    } catch (err) {
      throw describeStartError(binaryPath, err)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

/** The CLI prints one JSON document on stdout with --json; progress goes to stderr. */
export function parseJsonDocument(stdout: string): Record<string, unknown> | undefined {
  const text = stdout.trim()
  if (!text) return undefined
  const candidates = [text]
  const lastDoc = text.lastIndexOf('\n{')
  if (lastDoc >= 0) candidates.push(text.slice(lastDoc + 1))
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // try the next candidate
    }
  }
  return undefined
}

/** Text replies written by the target bot itself after `since`. */
export function pickBotReplies(messages: unknown, since: number, botId?: string): BotReply[] {
  if (!Array.isArray(messages)) return []
  const out: BotReply[] = []
  for (const raw of messages as RawMessage[]) {
    if (!raw || raw.role !== 'bot' || raw.kind !== 'text') continue
    if (typeof raw.text !== 'string' || !raw.text.trim()) continue
    const at = typeof raw.at === 'number' ? raw.at : 0
    if (at < since) continue
    const fromBot = raw.from && typeof raw.from.botId === 'string' ? raw.from.botId : undefined
    if (fromBot && botId && fromBot !== botId) continue
    out.push({ id: typeof raw.id === 'string' ? raw.id : '', at, text: raw.text })
  }
  return out.sort((a, b) => a.at - b.at)
}

/** The bot marked Chief of Staff in `openmausbot bots --json`. */
export async function resolveChiefOfStaff(exec: MausBotExec): Promise<{ id: string; name: string }> {
  let res: ExecResult
  try {
    res = await exec(['bots', '--json', '--quiet'])
  } catch (err) {
    throw err instanceof MausBotStartError ? new Error(err.message) : err
  }
  if (res.exitCode !== MAUSBOT_EXIT.done) {
    throw new Error(`openmausbot bots failed (exit ${String(res.exitCode)}): ${shortDetail(res)}`)
  }
  const bots = parseJsonDocument(res.stdout)?.bots
  const chief = Array.isArray(bots)
    ? (bots as Array<Record<string, unknown>>).find((b) => b?.chiefOfStaff === true && typeof b.id === 'string')
    : undefined
  if (!chief) throw new Error('No Chief of Staff bot found; set "bot" in the config file.')
  return { id: chief.id as string, name: typeof chief.name === 'string' ? chief.name : (chief.id as string) }
}

/** Stable tag for a new conversation's title, derived from its first message's --send-id. */
export function conversationTag(sendId: string): string {
  return `fb-${createHash('sha256').update(sendId).digest('hex').slice(0, 10)}`
}

/** `[tag] first line`, within the CLI's 80-character title limit; leading `[` keeps it from looking like a flag. */
export function taggedTitle(tag: string, text: string): string {
  const firstLine = text.split('\n').map((l) => l.trim()).find(Boolean) ?? ''
  return `[${tag}] ${firstLine}`.slice(0, 80).trimEnd()
}

export type FindOutcome = { kind: 'found'; threadId: string } | { kind: 'not-found' } | { kind: 'failed' }

function shortDetail(res: ExecResult): string {
  const line = (res.stderr || res.stdout).trim().split('\n').filter(Boolean).pop() ?? ''
  return line.slice(0, 300)
}

export class MausBotClient {
  private readonly exec: MausBotExec
  private readonly bot: string
  private readonly waitTimeout: string

  private async run(
    stage: 'send' | 'wait' | 'messages',
    args: string[],
    stdinText: string | undefined,
    threadId: string | undefined,
    signal: AbortSignal | undefined
  ): Promise<{ res: ExecResult } | { failed: ReplyOutcome }> {
    try {
      return { res: await this.exec(args, stdinText, signal) }
    } catch (err) {
      const start = err instanceof MausBotStartError ? err : describeStartError('openmausbot', err)
      return {
        failed: {
          kind: 'failed',
          ...(threadId ? { threadId } : {}),
          stage,
          exitCode: null,
          detail: start.message,
          startError: start.code
        }
      }
    }
  }

  constructor(opts: MausBotClientOptions) {
    this.exec = opts.exec
    this.bot = opts.bot
    this.waitTimeout = opts.waitTimeout ?? '30m'
  }

  /**
   * Sends `text` to a new conversation (threadId undefined) or an existing one,
   * waits for the job to settle, and returns the bot's new text replies.
   * `sendId` makes a redelivered Feishu event a no-op on the MausBot side.
   */
  async ask(params: {
    text: string
    threadId?: string
    sendId: string
    onThread?: (threadId: string) => void | Promise<void>
    /** Title for a new conversation; ignored when continuing one. */
    title?: string
    /** Aborting it kills the running CLI process. */
    signal?: AbortSignal
  }): Promise<ReplyOutcome> {
    const sendArgs = [
      'send',
      this.bot,
      '-',
      '--task',
      params.threadId ?? 'new',
      ...(!params.threadId && params.title ? ['--title', params.title] : []),
      '--send-id',
      params.sendId,
      '--json',
      '--quiet'
    ]
    const sendRun = await this.run('send', sendArgs, params.text, params.threadId, params.signal)
    if ('failed' in sendRun) return sendRun.failed
    const sent = sendRun.res
    const sentDoc = parseJsonDocument(sent.stdout)
    const threadId = typeof sentDoc?.taskId === 'string' ? sentDoc.taskId : params.threadId
    if (sent.exitCode !== MAUSBOT_EXIT.done || !threadId) {
      return {
        kind: 'failed',
        ...(threadId ? { threadId } : {}),
        stage: 'send',
        exitCode: sent.exitCode,
        detail: shortDetail(sent)
      }
    }
    await params.onThread?.(threadId)
    const since = typeof sentDoc?.since === 'number' ? sentDoc.since : typeof sentDoc?.at === 'number' ? sentDoc.at : 0

    const waitArgs = [
      'wait',
      '--thread',
      threadId,
      '--for',
      'job',
      '--on-input',
      'exit',
      '--timeout',
      this.waitTimeout,
      ...(since ? ['--since', String(since)] : []),
      '--json',
      '--quiet'
    ]
    const waitRun = await this.run('wait', waitArgs, undefined, threadId, params.signal)
    if ('failed' in waitRun) return waitRun.failed
    const waited = waitRun.res
    if (waited.exitCode === MAUSBOT_EXIT.needsInput) return { kind: 'needs-approval', threadId }
    if (waited.exitCode !== MAUSBOT_EXIT.done) {
      return { kind: 'failed', threadId, stage: 'wait', exitCode: waited.exitCode, detail: shortDetail(waited) }
    }
    const waitDoc = parseJsonDocument(waited.stdout)
    const botId = typeof waitDoc?.targetId === 'string' ? waitDoc.targetId : undefined
    let replies = pickBotReplies(waitDoc?.messages, since, botId)
    if (replies.length > 0) return { kind: 'replied', threadId, replies }

    const listRun = await this.run('messages', ['messages', '--thread', threadId, '--limit', '50', '--json', '--quiet'], undefined, threadId, params.signal)
    if ('failed' in listRun) return listRun.failed
    const listed = listRun.res
    if (listed.exitCode !== MAUSBOT_EXIT.done) {
      return { kind: 'failed', threadId, stage: 'messages', exitCode: listed.exitCode, detail: shortDetail(listed) }
    }
    const listDoc = parseJsonDocument(listed.stdout)
    const listBot = listDoc?.bot as { id?: unknown } | undefined
    replies = pickBotReplies(listDoc?.messages, since, typeof listBot?.id === 'string' ? listBot.id : botId)
    return { kind: 'replied', threadId, replies }
  }

  /** Read-only: the conversation whose title starts with `[tag]`, via `threads list`. */
  async findConversation(tag: string, signal?: AbortSignal): Promise<FindOutcome> {
    let res: ExecResult
    try {
      res = await this.exec(['threads', 'list', this.bot, '--json', '--quiet'], undefined, signal)
    } catch {
      return { kind: 'failed' }
    }
    if (res.exitCode !== MAUSBOT_EXIT.done) return { kind: 'failed' }
    const list = parseJsonDocument(res.stdout)?.threads
    if (!Array.isArray(list)) return { kind: 'failed' }
    const prefix = `[${tag}]`
    const hit = (list as Array<Record<string, unknown>>).find(
      (t) => typeof t?.id === 'string' && typeof t.title === 'string' && t.title.startsWith(prefix)
    )
    return hit ? { kind: 'found', threadId: hit.id as string } : { kind: 'not-found' }
  }
}
