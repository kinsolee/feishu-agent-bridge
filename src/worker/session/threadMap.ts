import { randomUUID } from 'node:crypto'
import { link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export interface ThreadLink {
  mausbotThreadId: string
  chatId: string
  createdAt: number
  updatedAt: number
}

/** Written before a topic's first message goes to MausBot; replaced by its link once that is saved. */
export interface PendingTopic {
  /** The --send-id of that first message. */
  sendId: string
  chatId: string
  createdAt: number
}

interface ThreadMapFile {
  version: 1
  links: Record<string, ThreadLink>
  pending?: Record<string, PendingTopic>
}

interface LockOwner {
  pid: number
  token: string
}

export interface ThreadMapOptions {
  /** Test hook: runs after a stale lock is seen and before it is taken over. */
  onStaleLock?: () => Promise<void>
  /** Test hook: runs after the takeover re-check and before the lock is replaced. */
  onStaleLockRechecked?: () => Promise<void>
}

export class ThreadMapError extends Error {}

/** Another live bridge already owns the state file. */
export class ThreadMapLockedError extends ThreadMapError {}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isLink(value: unknown): value is ThreadLink {
  return (
    isPlainObject(value) &&
    typeof value.mausbotThreadId === 'string' &&
    value.mausbotThreadId.length > 0 &&
    typeof value.chatId === 'string' &&
    Number.isFinite(value.createdAt) &&
    Number.isFinite(value.updatedAt)
  )
}

function isPending(value: unknown): value is PendingTopic {
  return (
    isPlainObject(value) &&
    typeof value.sendId === 'string' &&
    value.sendId.length > 0 &&
    typeof value.chatId === 'string' &&
    Number.isFinite(value.createdAt)
  )
}

function parseOwner(text: string): LockOwner | undefined {
  try {
    const raw = JSON.parse(text) as unknown
    if (isPlainObject(raw) && Number.isInteger(raw.pid) && typeof raw.token === 'string') {
      return { pid: raw.pid as number, token: raw.token }
    }
  } catch {
    // unreadable lock
  }
  return undefined
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Feishu topic anchor (root message id) → MausBot conversation id, kept in a
 * JSON file so a restarted bridge keeps replying into the same conversation.
 *
 * One writer per file: load() takes `<file>.lock` and a second instance is
 * refused while the owner is alive. A lock left by a dead process is taken over
 * by exactly one instance (see takeOverStaleLock).
 */
export class ThreadMap {
  private links = new Map<string, ThreadLink>()
  private pendingTopics = new Map<string, PendingTopic>()
  private writing: Promise<void> = Promise.resolve()
  private owner: LockOwner | undefined
  private readonly lockFile: string

  constructor(
    private readonly file: string,
    private readonly options: ThreadMapOptions = {}
  ) {
    this.lockFile = `${file}.lock`
  }

  async load(): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true })
    await this.acquireLock()
    try {
      const { links, pending } = await this.readFile()
      this.links = links
      this.pendingTopics = pending
    } catch (err) {
      await this.close()
      throw err
    }
  }

  async close(): Promise<void> {
    await this.writing.catch(() => {})
    if (!this.owner) return
    const owner = this.owner
    this.owner = undefined
    if (await this.lockHeldBy(owner)) await unlink(this.lockFile).catch(() => {})
  }

  get(anchor: string): ThreadLink | undefined {
    return this.links.get(anchor)
  }

  has(anchor: string): boolean {
    return this.links.has(anchor)
  }

  get size(): number {
    return this.links.size
  }

  getPending(topic: string): PendingTopic | undefined {
    return this.pendingTopics.get(topic)
  }

  /** Records that a topic's first message is about to be sent; kept in memory only if the write succeeds. */
  async setPending(topic: string, sendId: string, chatId: string): Promise<void> {
    if (!this.owner) throw new ThreadMapError(`Thread map is not loaded: ${this.file}`)
    const previous = this.pendingTopics.get(topic)
    this.pendingTopics.set(topic, { sendId, chatId, createdAt: Date.now() })
    try {
      await this.persist()
    } catch (err) {
      if (previous) this.pendingTopics.set(topic, previous)
      else this.pendingTopics.delete(topic)
      throw err
    }
  }

  async clearPending(topic: string): Promise<void> {
    if (!this.owner) throw new ThreadMapError(`Thread map is not loaded: ${this.file}`)
    if (!this.pendingTopics.delete(topic)) return
    await this.persist()
  }

  async set(anchor: string, mausbotThreadId: string, chatId: string): Promise<void> {
    if (!this.owner) throw new ThreadMapError(`Thread map is not loaded: ${this.file}`)
    this.pendingTopics.delete(anchor)
    const now = Date.now()
    const existing = this.links.get(anchor)
    this.links.set(anchor, {
      mausbotThreadId,
      chatId,
      createdAt: existing?.mausbotThreadId === mausbotThreadId ? existing.createdAt : now,
      updatedAt: now
    })
    await this.persist()
  }

  private async readFile(): Promise<{ links: Map<string, ThreadLink>; pending: Map<string, PendingTopic> }> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { links: new Map(), pending: new Map() }
      throw err
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new ThreadMapError(`Thread map file is not valid JSON; fix or move it aside: ${this.file}`)
    }
    if (!isPlainObject(parsed) || parsed.version !== 1) {
      throw new ThreadMapError(`Thread map file has an unknown version; fix or move it aside: ${this.file}`)
    }
    if (!isPlainObject(parsed.links)) {
      throw new ThreadMapError(`Thread map file has no valid "links" object; fix or move it aside: ${this.file}`)
    }
    const links = new Map<string, ThreadLink>()
    for (const [anchor, value] of Object.entries(parsed.links)) {
      if (!anchor || !isLink(value)) {
        throw new ThreadMapError(`Thread map file has an invalid entry "${anchor}"; fix or move it aside: ${this.file}`)
      }
      links.set(anchor, {
        mausbotThreadId: value.mausbotThreadId,
        chatId: value.chatId,
        createdAt: value.createdAt,
        updatedAt: value.updatedAt
      })
    }
    const pending = new Map<string, PendingTopic>()
    if (parsed.pending !== undefined) {
      if (!isPlainObject(parsed.pending)) {
        throw new ThreadMapError(`Thread map file has an invalid "pending" object; fix or move it aside: ${this.file}`)
      }
      for (const [topic, value] of Object.entries(parsed.pending)) {
        if (!topic || !isPending(value)) {
          throw new ThreadMapError(`Thread map file has an invalid pending entry "${topic}"; fix or move it aside: ${this.file}`)
        }
        if (!links.has(topic)) pending.set(topic, { sendId: value.sendId, chatId: value.chatId, createdAt: value.createdAt })
      }
    }
    return { links, pending }
  }

  private async acquireLock(): Promise<void> {
    const owner: LockOwner = { pid: process.pid, token: randomUUID() }
    // Write the full record first, then link it into place: link fails if the lock
    // exists, so readers never see a half-written lock.
    const tmp = `${this.lockFile}.${owner.token}.tmp`
    await writeFile(tmp, JSON.stringify(owner), { encoding: 'utf8', mode: 0o600 })
    try {
      if (!(await this.linkLock(tmp))) {
        await this.assertLockStale()
        await this.options.onStaleLock?.()
        await this.takeOverStaleLock(tmp)
      }
      this.owner = owner
    } finally {
      await unlink(tmp).catch(() => {})
    }
  }

  private async linkLock(tmp: string): Promise<boolean> {
    try {
      await link(tmp, this.lockFile)
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw err
    }
  }

  /** Throws if a live process holds the lock; returns whether a (stale) lock file exists. */
  private async assertLockStale(): Promise<boolean> {
    let text = ''
    try {
      text = await readFile(this.lockFile, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    }
    const current = parseOwner(text)
    if (current && processAlive(current.pid)) {
      throw new ThreadMapLockedError(
        `Another bridge (pid ${current.pid}) is using ${this.file}; stop it first or set a different "stateFile".`
      )
    }
    return true
  }

  /**
   * Only the instance that creates the takeover marker may remove a stale lock,
   * and it re-checks the lock while holding the marker. A live owner's lock is
   * therefore never removed, however two starting instances interleave.
   */
  private async takeOverStaleLock(tmp: string): Promise<void> {
    const marker = `${this.lockFile}.takeover`
    try {
      await writeFile(marker, String(process.pid), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      throw new ThreadMapLockedError(
        `Another bridge is taking over the stale lock for ${this.file}. If no other bridge is starting, delete ${marker} and start again.`
      )
    }
    try {
      const stalePresent = await this.assertLockStale()
      await this.options.onStaleLockRechecked?.()
      // A missing lock may be re-created by a fresh start at any moment, so only
      // a stale lock seen under the marker is removed; otherwise just try to link.
      if (stalePresent) {
        await unlink(this.lockFile).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err
        })
      }
      if (!(await this.linkLock(tmp))) {
        throw new ThreadMapLockedError(`Another bridge took the lock for ${this.file} first; stop it first or set a different "stateFile".`)
      }
    } finally {
      await unlink(marker).catch(() => {})
    }
  }

  private async lockHeldBy(owner: LockOwner): Promise<boolean> {
    const current = parseOwner(await readFile(this.lockFile, 'utf8').catch(() => ''))
    return current?.token === owner.token
  }

  private persist(): Promise<void> {
    const snapshot: ThreadMapFile = {
      version: 1,
      links: Object.fromEntries(this.links),
      ...(this.pendingTopics.size ? { pending: Object.fromEntries(this.pendingTopics) } : {})
    }
    const owner = this.owner
    this.writing = this.writing.catch(() => {}).then(async () => {
      if (!owner || !(await this.lockHeldBy(owner))) {
        throw new ThreadMapLockedError(`Lost the lock for ${this.file}; not writing.`)
      }
      const tmp = `${this.file}.${owner.token}.tmp`
      await writeFile(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await rename(tmp, this.file)
    })
    return this.writing
  }
}
