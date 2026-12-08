import { AgentReplyError, type AgentResponder } from '../bridge'
import type { ThreadMap } from '../session/threadMap'
import type { LogStore } from '../store/logStore'
import { MAUSBOT_EXIT, type MausBotClient, type ReplyOutcome } from './mausbot'

export const APPROVAL_REPLY = 'MausBot 这边在等人批准或补充信息，请到 MausBot 里批准后，再在这个话题里接着说。'

const NO_TOPIC_NOTE = '（飞书没有返回话题号，这次对话不会被记住；之后请重新 @ 我，会另开对话。）'

export interface MausBotResponderOptions {
  client: Pick<MausBotClient, 'ask'>
  threads: Pick<ThreadMap, 'get' | 'set' | 'has'>
  logs: LogStore
  /** Shown as the reply card title. */
  name: string
}

export interface MausBotResponder extends AgentResponder {
  /** True when the topic has a conversation, saved or still waiting to be saved. */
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
    hasTopic: (topic) => threads.has(topic) || unsaved.has(topic),
    async respond({ text, chatId, topic, sendKey, signal }) {
      const waiting = topic ? unsaved.get(topic) : undefined
      if (topic && waiting && !(await save(topic, waiting.conversation, waiting.chatId))) {
        throw new AgentReplyError(saveFailedNotice(waiting.conversation))
      }
      const known = topic ? threads.get(topic)?.mausbotThreadId : undefined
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
