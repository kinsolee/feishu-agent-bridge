import { spawnCli } from './cliRunner'

export interface ExecResult {
  exitCode: number | null
  stdout: string
  stderr: string
}

export type MausBotExec = (args: string[], stdinText?: string) => Promise<ExecResult>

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
  | { kind: 'failed'; threadId?: string; stage: 'send' | 'wait' | 'messages'; exitCode: number | null; detail: string }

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
  return async (args, stdinText) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await spawnCli({
        binaryPath,
        args,
        signal: controller.signal,
        ...(stdinText !== undefined ? { stdinText } : {})
      })
      return { exitCode: res.aborted ? null : res.exitCode, stdout: res.stdout, stderr: res.stderr }
    } finally {
      clearTimeout(timer)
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
  const res = await exec(['bots', '--json', '--quiet'])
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

function shortDetail(res: ExecResult): string {
  const line = (res.stderr || res.stdout).trim().split('\n').filter(Boolean).pop() ?? ''
  return line.slice(0, 300)
}

export class MausBotClient {
  private readonly exec: MausBotExec
  private readonly bot: string
  private readonly waitTimeout: string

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
  }): Promise<ReplyOutcome> {
    const sendArgs = [
      'send',
      this.bot,
      '-',
      '--task',
      params.threadId ?? 'new',
      '--send-id',
      params.sendId,
      '--json',
      '--quiet'
    ]
    const sent = await this.exec(sendArgs, params.text)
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
    const waited = await this.exec(waitArgs)
    if (waited.exitCode === MAUSBOT_EXIT.needsInput) return { kind: 'needs-approval', threadId }
    if (waited.exitCode !== MAUSBOT_EXIT.done) {
      return { kind: 'failed', threadId, stage: 'wait', exitCode: waited.exitCode, detail: shortDetail(waited) }
    }
    const waitDoc = parseJsonDocument(waited.stdout)
    const botId = typeof waitDoc?.targetId === 'string' ? waitDoc.targetId : undefined
    let replies = pickBotReplies(waitDoc?.messages, since, botId)
    if (replies.length > 0) return { kind: 'replied', threadId, replies }

    const listed = await this.exec(['messages', '--thread', threadId, '--limit', '50', '--json', '--quiet'])
    if (listed.exitCode !== MAUSBOT_EXIT.done) {
      return { kind: 'failed', threadId, stage: 'messages', exitCode: listed.exitCode, detail: shortDetail(listed) }
    }
    const listDoc = parseJsonDocument(listed.stdout)
    const listBot = listDoc?.bot as { id?: unknown } | undefined
    replies = pickBotReplies(listDoc?.messages, since, typeof listBot?.id === 'string' ? listBot.id : botId)
    return { kind: 'replied', threadId, replies }
  }
}
