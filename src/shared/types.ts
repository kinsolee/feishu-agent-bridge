export type FeishuDomain = 'feishu' | 'lark'

export type FeishuChatType = 'p2p' | 'group' | 'topic'

export type ReplyFormat = 'card' | 'markdown' | 'text'

export type ReplyStyle = 'stream' | 'once'

export type SafetyMode = 'read-only' | 'confirm' | 'full'

export type BotConnectionState =
  | 'stopped'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error'

export interface BotTriggerRules {
  /** Whether to reply to all direct (p2p) messages. */
  replyAllP2P: boolean
  /** Whether group chats require @mentioning the bot. Default true. */
  groupRequireMention: boolean
  /**
   * When true (default), only users/chats in allowUsers or allowChats are served.
   * Safer default for local code execution.
   */
  whitelistOnly: boolean
  /** Allowed Feishu open_id / user_id list. */
  allowUsers: string[]
  /** Allowed Feishu chat_id list. */
  allowChats: string[]
  /** Blocked Feishu open_id / user_id list. */
  denyUsers: string[]
  /** Blocked Feishu chat_id list. */
  denyChats: string[]
  /** Admin open_ids allowed to run privileged commands like /agent. */
  adminUsers: string[]
}

export interface BotConfig {
  id: string
  name: string
  description: string
  /** Data URI (data:image/...) cached by worker so sandboxed panel needs no network. */
  avatarDataUri?: string
  /** Feishu bot open_id fetched via /bot/v3/info (used to detect @mentions). */
  botOpenId?: string
  domain: FeishuDomain
  appId: string
  enabled: boolean
  /** Multi-line Markdown System Prompt. */
  systemPrompt: string
  /** Selected AgentAdapter id; empty string ('') means inherit target Orca workspace's default agent. */
  agentId: string
  /** Optional model override passed to the Agent CLI (empty = CLI default). */
  model: string
  /** Orca execution environment ('local' or remote/SSH environment id/name). */
  environment: string
  /** Exact Orca workspace / worktree ID (distinguishes multiple workspaces under the same path); empty = active workspace. */
  workspaceId: string
  /** Working directory fallback; derived automatically from the bound Orca workspace. */
  cwd: string
  /** Optional directory containing business rules (AGENTS.md / CLAUDE.md / .feishu-rules.md). */
  contextDir: string
  triggers: BotTriggerRules
  /** Message format sent back to Feishu ('card' | 'markdown' | 'text'). */
  replyFormat: ReplyFormat
  /** Add a temporary "working" reaction to the user's message; removed when the task ends. */
  reactionEnabled: boolean
  /** Proactively push Orca agent blocked/done alerts to Feishu. */
  proactiveAlerts: boolean
  /** Automatically fetch recent group/topic messages as context on @mention. */
  autoFetchThreadContext: boolean
  /** Maximum messages requested for recent chat context; omitted in older configs. */
  chatContextMessageLimit?: number
  /** Automatically publish long replies as an Orca Artifact link. */
  autoArtifactOnLongReply: boolean
  replyStyle: ReplyStyle
  safetyMode: SafetyMode
  /** Max single task duration in seconds (10..600). */
  timeoutSec: number
  /** Max concurrent tasks for this bot (1..10). */
  maxConcurrency: number
  /** Max conversation turns kept per session (1..50). */
  maxHistoryTurns: number
  createdAt: number
  updatedAt: number
}

export interface BotSecretMask {
  hasAppSecret: boolean
  appSecretMasked: string
  hasVerificationToken: boolean
  verificationTokenMasked: string
  hasEncryptKey: boolean
  encryptKeyMasked: string
}

export interface BotStats {
  todayDate: string
  todayMessages: number
  totalTasks: number
  successTasks: number
  failedTasks: number
  avgDurationMs: number
}

export interface BotRuntimeStatus {
  state: BotConnectionState
  lastError?: string
  connectedAt?: number
  reconnectAttempt: number
  activeTasks: number
}

export interface BotCreateInput {
  name: string
  description?: string
  avatarDataUri?: string
  botOpenId?: string
  domain: FeishuDomain
  appId: string
  appSecret: string
  verificationToken?: string
  encryptKey?: string
  enabled?: boolean
  systemPrompt?: string
  agentId?: string
  model?: string
  environment?: string
  workspaceId?: string
  cwd?: string
  contextDir?: string
  triggers?: Partial<BotTriggerRules>
  replyFormat?: ReplyFormat
  reactionEnabled?: boolean
  proactiveAlerts?: boolean
  autoFetchThreadContext?: boolean
  chatContextMessageLimit?: number
  autoArtifactOnLongReply?: boolean
  replyStyle?: ReplyStyle
  safetyMode?: SafetyMode
  timeoutSec?: number
  maxConcurrency?: number
  maxHistoryTurns?: number
}

export interface BotUpdateInput {
  id: string
  name?: string
  description?: string
  avatarDataUri?: string
  botOpenId?: string
  domain?: FeishuDomain
  appId?: string
  /** Only updated when provided and non-empty. */
  appSecret?: string
  verificationToken?: string
  encryptKey?: string
  enabled?: boolean
  systemPrompt?: string
  agentId?: string
  model?: string
  environment?: string
  workspaceId?: string
  cwd?: string
  contextDir?: string
  triggers?: Partial<BotTriggerRules>
  replyFormat?: ReplyFormat
  reactionEnabled?: boolean
  proactiveAlerts?: boolean
  autoFetchThreadContext?: boolean
  chatContextMessageLimit?: number
  autoArtifactOnLongReply?: boolean
  replyStyle?: ReplyStyle
  safetyMode?: SafetyMode
  timeoutSec?: number
  maxConcurrency?: number
  maxHistoryTurns?: number
}

export interface TestConnectionInput {
  domain: FeishuDomain
  appId: string
  /** Optional when re-testing an existing saved bot by botId. */
  appSecret?: string
  botId?: string
}

export interface TestConnectionResult {
  ok: boolean
  botName?: string
  botOpenId?: string
  avatarDataUri?: string
  activateStatus?: number
  error?: string
}

export interface QrAuthStartInput {
  domain: FeishuDomain
  botName?: string
}

export interface QrAuthStartResult {
  sessionId: string
  authUrl: string
  qrDataUri: string
  expireIn: number
}

export type QrAuthUpdateEvent =
  | {
      sessionId: string
      status: 'polling' | 'slow_down' | 'domain_switched'
    }
  | {
      sessionId: string
      status: 'success'
      domain: FeishuDomain
      appId: string
      appSecret: string
      userOpenId?: string
      botName?: string
      botOpenId?: string
      avatarDataUri?: string
    }
  | {
      sessionId: string
      status: 'error'
      error: string
    }

export interface AgentCapabilities {
  supportsStreaming: boolean
  supportsReadOnly: boolean
  readOnlyMechanism?: string
  supportsToolApproval: boolean
  limitationNote?: string
}

export interface SessionTurn {
  role: 'user' | 'assistant'
  /** Truncated / summarized preview or full turn text used in context. */
  content: string
  timestamp: number
}

export interface SessionRecord {
  sessionKey: string
  botId: string
  chatId: string
  chatType: FeishuChatType
  threadId?: string
  senderOpenId?: string
  paused?: boolean
  /** Whether this session has already received the bot role/context block. */
  contextSynced?: boolean
  agentIdOverride?: string
  modelOverride?: string
  turns: SessionTurn[]
  updatedAt: number
}

export type LogLevel = 'info' | 'warn' | 'error'

export interface LogEntry {
  id: string
  timestamp: number
  level: LogLevel
  botId?: string
  scope: string
  message: string
}

export const DEFAULT_TASK_TIMEOUT_SEC = 600
export const MIN_TASK_TIMEOUT_SEC = 10
export const MAX_TASK_TIMEOUT_SEC = 3600
export const DEFAULT_CHAT_CONTEXT_MESSAGE_LIMIT = 50
export const MAX_CHAT_CONTEXT_MESSAGE_LIMIT = 50

export const DEFAULT_TRIGGER_RULES: BotTriggerRules = {
  replyAllP2P: true,
  groupRequireMention: true,
  whitelistOnly: true,
  allowUsers: [],
  allowChats: [],
  denyUsers: [],
  denyChats: [],
  adminUsers: []
}

export const DEFAULT_SYSTEM_PROMPT_ZH = `你是一名通过飞书与用户协作的全能智能助手。

## 回复与行事准则
- 准确理解用户意图，回复清晰、精炼、有条理，善用 Markdown 分段与列表提升可读性。
- 无论是日常问答、信息总结、文案写作，还是结合本地工作区处理文档与任务，都基于事实作答；不确定时坦诚说明。
- 涉及删除文件、覆盖重要内容或执行高风险操作前，必须先说明影响并征得用户确认。
- 严禁泄露密钥、Token、密码等敏感信息。`

export const DEFAULT_SYSTEM_PROMPT_EN = `You are a versatile AI assistant collaborating with users through Feishu / Lark.

## Guidelines
- Understand the user's intent accurately and reply clearly, concisely, and with clean Markdown structure.
- Whether handling general Q&A, summarizing information, drafting content, or working with files in the local workspace, rely on verified facts and state uncertainty honestly.
- Before deleting files, overwriting important content, or running high-risk operations, explain the impact and ask for confirmation.
- Never expose secrets, tokens, passwords, or sensitive credentials.`
