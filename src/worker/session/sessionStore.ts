import type { FeishuChatType, SessionRecord, SessionTurn } from '../../shared/types'

const MAX_TURN_CHARS = 4000

export function makeSessionKey(
  chatType: FeishuChatType,
  chatId: string,
  senderOpenId: string,
  threadId?: string
): string {
  if (chatType === 'p2p') {
    return `p2p:${senderOpenId || chatId}`
  }
  if (chatType === 'topic' || threadId) {
    return `topic:${chatId}:${threadId || chatId}`
  }
  return `group:${chatId}`
}

export class SessionStore {
  private readonly sessions = new Map<string, SessionRecord>()

  private mapKey(botId: string, sessionKey: string): string {
    return `${botId}::${sessionKey}`
  }

  listByBot(botId: string): SessionRecord[] {
    return Array.from(this.sessions.values())
      .filter((s) => s.botId === botId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  listAll(): SessionRecord[] {
    return Array.from(this.sessions.values()).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  get(botId: string, sessionKey: string): SessionRecord | undefined {
    return this.sessions.get(this.mapKey(botId, sessionKey))
  }

  async appendTurn(params: {
    botId: string
    sessionKey: string
    chatId: string
    chatType: FeishuChatType
    threadId?: string
    senderOpenId?: string
    userText: string
    assistantText: string
    maxHistoryTurns: number
  }): Promise<SessionRecord> {
    const key = this.mapKey(params.botId, params.sessionKey)
    const now = Date.now()
    const existing = this.sessions.get(key)
    const turns: SessionTurn[] = existing ? [...existing.turns] : []
    turns.push(
      { role: 'user', content: params.userText.slice(0, MAX_TURN_CHARS), timestamp: now },
      { role: 'assistant', content: params.assistantText.slice(0, MAX_TURN_CHARS), timestamp: now }
    )

    const maxEntries = Math.max(1, params.maxHistoryTurns) * 2
    const trimmed = turns.length > maxEntries ? turns.slice(turns.length - maxEntries) : turns

    const rec: SessionRecord = {
      sessionKey: params.sessionKey,
      botId: params.botId,
      chatId: params.chatId,
      chatType: params.chatType,
      threadId: params.threadId ?? existing?.threadId,
      senderOpenId: params.senderOpenId ?? existing?.senderOpenId,
      paused: existing?.paused,
      contextSynced: existing?.contextSynced,
      agentIdOverride: existing?.agentIdOverride,
      modelOverride: existing?.modelOverride,
      turns: trimmed,
      updatedAt: now
    }
    this.sessions.set(key, rec)
    return rec
  }

  async markContextSynced(botId: string, sessionKey: string): Promise<void> {
    const key = this.mapKey(botId, sessionKey)
    const existing = this.sessions.get(key)
    if (!existing || existing.contextSynced) return
    this.sessions.set(key, { ...existing, contextSynced: true, updatedAt: Date.now() })
  }

  async resetContextSyncForBot(botId: string): Promise<void> {
    for (const [key, rec] of this.sessions.entries()) {
      if (rec.botId === botId && rec.contextSynced) {
        this.sessions.set(key, { ...rec, contextSynced: false, updatedAt: Date.now() })
      }
    }
  }

  async setPaused(
    botId: string,
    sessionKey: string,
    chatId: string,
    chatType: FeishuChatType,
    paused: boolean,
    threadId?: string,
    senderOpenId?: string
  ): Promise<SessionRecord> {
    const key = this.mapKey(botId, sessionKey)
    const existing = this.sessions.get(key)
    const rec: SessionRecord = existing
      ? {
          ...existing,
          chatType,
          threadId: threadId ?? existing.threadId,
          paused,
          updatedAt: Date.now()
        }
      : {
          sessionKey,
          botId,
          chatId,
          chatType,
          threadId,
          senderOpenId,
          paused,
          turns: [],
          updatedAt: Date.now()
        }
    this.sessions.set(key, rec)
    return rec
  }

  async setAgentOverride(
    botId: string,
    sessionKey: string,
    chatId: string,
    chatType: FeishuChatType,
    agentId: string,
    threadId?: string
  ): Promise<SessionRecord> {
    const key = this.mapKey(botId, sessionKey)
    const existing = this.sessions.get(key)
    const rec: SessionRecord = existing
      ? {
          ...existing,
          chatType,
          threadId: threadId ?? existing.threadId,
          agentIdOverride: agentId,
          contextSynced: undefined,
          updatedAt: Date.now()
        }
      : {
          sessionKey,
          botId,
          chatId,
          chatType,
          threadId,
          agentIdOverride: agentId,
          turns: [],
          updatedAt: Date.now()
        }
    this.sessions.set(key, rec)
    return rec
  }

  async setModelOverride(
    botId: string,
    sessionKey: string,
    chatId: string,
    chatType: FeishuChatType,
    model: string | undefined,
    threadId?: string
  ): Promise<SessionRecord> {
    const key = this.mapKey(botId, sessionKey)
    const existing = this.sessions.get(key)
    const rec: SessionRecord = existing
      ? { ...existing, chatType, threadId: threadId ?? existing.threadId, modelOverride: model, updatedAt: Date.now() }
      : {
          sessionKey,
          botId,
          chatId,
          chatType,
          threadId,
          modelOverride: model,
          turns: [],
          updatedAt: Date.now()
        }
    this.sessions.set(key, rec)
    return rec
  }

  async clear(botId: string, sessionKey?: string): Promise<void> {
    if (sessionKey) {
      this.sessions.delete(this.mapKey(botId, sessionKey))
    } else {
      for (const [k, rec] of this.sessions.entries()) {
        if (rec.botId === botId) this.sessions.delete(k)
      }
    }
  }

  buildPromptWithContext(botId: string, sessionKey: string, userMessage: string): string {
    const rec = this.get(botId, sessionKey)
    if (!rec || rec.turns.length === 0) {
      return userMessage
    }
    const historyLines = rec.turns.map(
      (t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.content}`
    )
    return `Previous conversation context:\n${historyLines.join('\n\n')}\n\nCurrent user message:\n${userMessage}`
  }
}
