import { randomUUID } from 'node:crypto'
import { link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export interface ThreadLink {
  mausbotThreadId: string
  chatId: string
  createdAt: number
  updatedAt: number
}

interface ThreadMapFile {
  version: 1
  links: Record<string, ThreadLink>
}

interface LockOwner {
  pid: number
  token: string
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
 * refused while the owner is alive. A lock left by a dead process is taken over.
 */
export class ThreadMap {
  private links = new Map<string, ThreadLink>()
  private writing: Promise<void> = Promise.resolve()
  private owner: LockOwner | undefined
  private readonly lockFile: string

  constructor(private readonly file: string) {
    this.lockFile = `${file}.lock`
  }

  async load(): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true })
    await this.acquireLock()
    try {
      this.links = await this.readFile()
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

  async set(anchor: string, mausbotThreadId: string, chatId: string): Promise<void> {
    if (!this.owner) throw new ThreadMapError(`Thread map is not loaded: ${this.file}`)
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

  private async readFile(): Promise<Map<string, ThreadLink>> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Map()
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
    return links
  }

  private async acquireLock(): Promise<void> {
    const owner: LockOwner = { pid: process.pid, token: randomUUID() }
    // Write the full record first, then link it into place: link fails if the lock
    // exists, so readers never see a half-written lock.
    const tmp = `${this.lockFile}.${owner.token}.tmp`
    await writeFile(tmp, JSON.stringify(owner), { encoding: 'utf8', mode: 0o600 })
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await link(tmp, this.lockFile)
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
          const current = parseOwner(await readFile(this.lockFile, 'utf8').catch(() => ''))
          if (current && processAlive(current.pid)) {
            throw new ThreadMapLockedError(
              `Another bridge (pid ${current.pid}) is using ${this.file}; stop it first or set a different "stateFile".`
            )
          }
          // Stale lock from a dead process (or unreadable): move it aside and retry once.
          await rename(this.lockFile, `${this.lockFile}.stale-${owner.token}`).catch(() => {})
          await unlink(`${this.lockFile}.stale-${owner.token}`).catch(() => {})
          continue
        }
        // Two instances taking over the same stale lock: only the one whose token
        // is in the file afterwards owns it.
        if (await this.lockHeldBy(owner)) {
          this.owner = owner
          return
        }
        break
      }
      throw new ThreadMapLockedError(`Could not take the lock for ${this.file}; another bridge may be starting.`)
    } finally {
      await unlink(tmp).catch(() => {})
    }
  }

  private async lockHeldBy(owner: LockOwner): Promise<boolean> {
    const current = parseOwner(await readFile(this.lockFile, 'utf8').catch(() => ''))
    return current?.token === owner.token
  }

  private persist(): Promise<void> {
    const snapshot: ThreadMapFile = { version: 1, links: Object.fromEntries(this.links) }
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
