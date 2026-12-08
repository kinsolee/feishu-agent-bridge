import { AgentReplyError, type AgentResponder } from '../bridge'
import type { ThreadMap } from '../session/threadMap'
import type { LogStore } from '../store/logStore'
import { MAUSBOT_EXIT, type MausBotClient } from './mausbot'

export const APPROVAL_REPLY = 'MausBot 这边在等人批准或补充信息，请到 MausBot 里批准后，再在这个话题里接着说。'

export interface MausBotResponderOptions {
  client: Pick<MausBotClient, 'ask'>
  threads: Pick<ThreadMap, 'get' | 'set'>
  logs: LogStore
  /** Shown as the reply card title. */
  name: string
}

/** One Feishu topic (anchor) = one MausBot conversation, remembered in the thread map. */
export function createMausBotResponder(opts: MausBotResponderOptions): AgentResponder {
  const { client, threads, logs } = opts
  return {
    name: opts.name,
    async respond({ text, chatId, anchor, sendKey, signal }) {
      const known = threads.get(anchor)?.mausbotThreadId
      const outcome = await client.ask({
        text,
        ...(known ? { threadId: known } : {}),
        sendId: sendKey,
        signal,
        onThread: async (threadId) => {
          if (threadId === known) return
          try {
            await threads.set(anchor, threadId, chatId)
          } catch (err) {
            logs.error('mausbot', `Could not save topic ${anchor} → ${threadId}: ${logs.sanitize(String(err))}`)
          }
        }
      })
      if (signal.aborted) return ''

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
            `openmausbot ${outcome.stage} failed (exit ${String(outcome.exitCode)}): ${logs.sanitize(outcome.detail)}`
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
  }
}
