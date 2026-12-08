import { AgentReplyError, type AgentResponder } from '../bridge'
import type { ThreadMap } from '../session/threadMap'
import type { LogStore } from '../store/logStore'
import { conversationTag, MAUSBOT_EXIT, taggedTitle, type MausBotClient, type ReplyOutcome } from './mausbot'

export const APPROVAL_REPLY = 'MausBot 这边在等人批准或补充信息，请到 MausBot 里批准后，再在这个话题里接着说。'

const NO_TOPIC_NOTE = '（飞书没有返回话题号，这次对话不会被记住；之后请重新 @ 我，会另开对话。）'

export interface MausBotResponderOptions {
  client: Pick<MausBotClient, 'ask' | 'findConversation'>
  threads: Pick<ThreadMap, 'get' | 'set' | 'has' | 'getPending' | 'setPending' | 'clearPending'>
  logs: LogStore
  /** Shown as the reply card title. */
  name: string
}

export interface MausBotResponder extends AgentResponder {
  /** True when the topic has a conversation: saved, waiting to be saved, or recorded as about to be created. */
  hasTopic(topic: string): boolean
}

type FailedOutcome = Extract<ReplyOutcome, { kind: 'failed' }>

/** A fixed label for the log: never the CLI's own output, which can quote the user's message. */
function failureCategory(outcome: FailedOutcome): string {
  if (outcome.startError) return `cannot-start ${outcome.startError}`
  switch (outcome.exitCode) {
    case null:
      return 'killed'
    case MAUSBOT_EXIT.failed:
      return 'cli-failed'
    case MAUSBOT_EXIT.usage:
      return 'usage'
    case MAUSBOT_EXIT.timedOut:
      return 'timed-out'
    default:
      return 'unexpected-exit'
  }
}

function saveFailedNotice(conversation: string): string {
  return (
    `这个话题和 MausBot 对话（${conversation}）的对应没能存进状态文件，重启后这个话题会接不上。` +
    '请检查配置里 stateFile 所在目录能否写入；存好之前，这个话题里的新消息先不发给 MausBot。'
  )
}

const PENDING_SAVE_FAILED =
  '没能在状态文件里先记下这个话题（用来重启后找回对话），这条先不发给 MausBot。' +
  '请检查配置里 stateFile 所在目录能否写入，然后再发一次。'

const RECOVERY_LOOKUP_FAILED =
  '桥重启前这个话题已经开了 MausBot 对话，但现在没查到对话列表，这条先不发，免得另开对话。请稍后在这个话题里再发一次。'

function recoveryNotFoundNotice(tag: string): string {
  return (
    `桥重启前这个话题的第一条消息已经发给过 MausBot（对话标题以 [${tag}] 开头），` +
    '但现在按这个标题没找到那个对话，可能被改了名或删了。这条先不发，也不会另开对话。' +
    `请到 MausBot 里核对原对话：要接着原对话，把它的标题改回以 [${tag}] 开头，再在这个话题里发一次；` +
    '确认原对话已经没有了，请开一个新话题再 @ 我。'
  )
}

/** One Feishu topic (thread) = one MausBot conversation, remembered in the thread map. */
export function createMausBotResponder(opts: MausBotResponderOptions): MausBotResponder {
  const { client, threads, logs } = opts
  // Conversations already created for a topic whose link could not be written yet.
  const unsaved = new Map<string, { conversation: string; chatId: string }>()

  async function save(topic: string, conversation: string, chatId: string): Promise<boolean> {
    try {
      await threads.set(topic, conversation, chatId)
      unsaved.delete(topic)
      return true
    } catch (err) {
      unsaved.set(topic, { conversation, chatId })
      logs.error('mausbot', `Could not save topic ${topic} → ${conversation}: ${logs.sanitize(String(err))}`)
      return false
    }
  }

  /**
   * After a restart, a topic with only a recovery record: the conversation id was never stored, and the
   * CLI lists no field that ties a conversation to its first --send-id, so the title tag is the only lead.
   */
  async function recover(topic: string, signal: AbortSignal): Promise<void> {
    const pending = threads.getPending(topic)
    if (!pending || threads.has(topic) || unsaved.has(topic)) return
    const tag = conversationTag(pending.sendId)
    const found = await client.findConversation(tag, signal)
    if (signal.aborted) return
    if (found.kind === 'failed') {
      logs.error('mausbot', `Could not list conversations to recover topic ${topic}`)
      throw new AgentReplyError(RECOVERY_LOOKUP_FAILED)
    }
    if (found.kind === 'not-found') {
      // A renamed conversation looks the same as none: keep the record rather than open a second one.
      logs.error('mausbot', `Topic ${topic}: no conversation titled [${tag}]; kept its recovery record, sent nothing.`)
      throw new AgentReplyError(recoveryNotFoundNotice(tag))
    }
    logs.info('mausbot', `Recovered topic ${topic} → ${found.threadId}`)
    if (!(await save(topic, found.threadId, pending.chatId))) {
      throw new AgentReplyError(saveFailedNotice(found.threadId))
    }
  }

  /** The first send failed without naming a conversation: link it if one was made anyway, else drop the record. */
  async function settleUncreated(topic: string, sendKey: string, chatId: string, signal: AbortSignal): Promise<void> {
    const found = await client.findConversation(conversationTag(sendKey), signal)
    if (found.kind === 'found') await save(topic, found.threadId, chatId)
    else if (found.kind === 'not-found') await threads.clearPending(topic).catch(() => undefined)
  }

  function toReply(outcome: ReplyOutcome): string {
    switch (outcome.kind) {
      case 'replied': {
        const body = outcome.replies.map((r) => r.text.trim()).filter(Boolean).join('\n\n')
        return body || 'MausBot 已处理完，但没有文字回复。'
      }
      case 'needs-approval':
        logs.info('mausbot', `Conversation ${outcome.threadId} is waiting for approval in MausBot.`)
        return APPROVAL_REPLY
      case 'failed': {
        logs.error(
          'mausbot',
          `openmausbot ${outcome.stage} failed (exit ${String(outcome.exitCode)}, ${failureCategory(outcome)})`
        )
        if (outcome.startError) {
          throw new AgentReplyError(`调用 MausBot 命令行失败：${outcome.detail}`)
        }
        if (outcome.stage === 'wait' && outcome.exitCode === MAUSBOT_EXIT.timedOut) {
          throw new AgentReplyError('MausBot 还没处理完（等待超时），结果请到 MausBot 里查看。')
        }
        throw new AgentReplyError(
          `调用 MausBot 命令行出错（${outcome.stage}，退出码 ${String(outcome.exitCode)}），` +
            '请检查 openmausbot 是否已登录、配置里的 bot 名是否正确。'
        )
      }
    }
  }

  return {
    name: opts.name,
    hasTopic: (topic) => threads.has(topic) || unsaved.has(topic) || threads.getPending(topic) !== undefined,
    async respond({ text, chatId, topic, sendKey, signal }) {
      const waiting = topic ? unsaved.get(topic) : undefined
      if (topic && waiting && !(await save(topic, waiting.conversation, waiting.chatId))) {
        throw new AgentReplyError(saveFailedNotice(waiting.conversation))
      }
      if (topic) await recover(topic, signal)
      if (signal.aborted) return ''
      const known = topic ? threads.get(topic)?.mausbotThreadId : undefined
      if (topic && !known) {
        try {
          await threads.setPending(topic, sendKey, chatId)
        } catch (err) {
          logs.error('mausbot', `Could not record topic ${topic} before sending: ${logs.sanitize(String(err))}`)
          throw new AgentReplyError(PENDING_SAVE_FAILED)
        }
      }
      let savedOk = true
      const outcome = await client.ask({
        text,
        ...(known ? { threadId: known } : {}),
        ...(topic && !known ? { title: taggedTitle(conversationTag(sendKey), text) } : {}),
        sendId: sendKey,
        signal,
        onThread: async (conversation) => {
          if (!topic || conversation === known) return
          savedOk = await save(topic, conversation, chatId)
        }
      })
      if (signal.aborted) return ''
      if (topic && !known && !outcome.threadId) await settleUncreated(topic, sendKey, chatId, signal)

      let reply: string
      let failure: AgentReplyError | undefined
      try {
        reply = toReply(outcome)
      } catch (err) {
        if (!(err instanceof AgentReplyError)) throw err
        failure = err
        reply = err.message
      }
      if (!savedOk && outcome.threadId) {
        throw new AgentReplyError(`${saveFailedNotice(outcome.threadId)}\n\n${reply}`)
      }
      if (failure) throw failure
      return topic ? reply : `${reply}\n\n${NO_TOPIC_NOTE}`
    }
  }
}
