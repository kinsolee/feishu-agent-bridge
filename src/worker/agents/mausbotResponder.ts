import { AgentReplyError, type AgentResponder } from '../bridge'
import type { ThreadMap } from '../session/threadMap'
import type { LogStore } from '../store/logStore'
import { MAUSBOT_EXIT, type MausBotClient, type ReplyOutcome } from './mausbot'

export const APPROVAL_REPLY = 'MausBot 这边在等人批准或补充信息，请到 MausBot 里批准后，再在这个话题里接着说。'

const NO_TOPIC_NOTE = '（飞书没有返回话题号，这次对话不会被记住；之后请重新 @ 我，会另开对话。）'

export interface MausBotResponderOptions {
  client: Pick<MausBotClient, 'ask'>
  threads: Pick<ThreadMap, 'get' | 'set' | 'has' | 'getPending' | 'setPending'>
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

const FIRST_SEND_UNCONFIRMED =
  '第一条消息的发送结果待核对，请到 MausBot 查看。核对清楚之前，这个话题里的消息先不发给 MausBot，也不会另开对话；' +
  '要接着聊，请开一个新话题再 @ 我。'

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

  /** A recovery record with no conversation id: the first send may or may not have opened one. */
  function unconfirmed(topic: string): boolean {
    return threads.getPending(topic) !== undefined && !threads.has(topic) && !unsaved.has(topic)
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
      // Kept until a person clears the record: a second conversation for the topic is worse than a pause.
      if (topic && unconfirmed(topic)) {
        logs.error('mausbot', `Topic ${topic}: its first send is unconfirmed; kept the recovery record, sent nothing.`)
        throw new AgentReplyError(FIRST_SEND_UNCONFIRMED)
      }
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
        sendId: sendKey,
        signal,
        onThread: async (conversation) => {
          if (!topic || conversation === known) return
          savedOk = await save(topic, conversation, chatId)
        }
      })
      if (signal.aborted) return ''
      // A failed send that still named its conversation: link it, so the topic is not left unconfirmed.
      if (topic && !known && outcome.threadId && !threads.has(topic) && !unsaved.has(topic)) {
        savedOk = await save(topic, outcome.threadId, chatId)
      }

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
      if (failure && topic && unconfirmed(topic)) {
        throw new AgentReplyError(`${failure.message}\n\n${FIRST_SEND_UNCONFIRMED}`)
      }
      if (failure) throw failure
      return topic ? reply : `${reply}\n\n${NO_TOPIC_NOTE}`
    }
  }
}
