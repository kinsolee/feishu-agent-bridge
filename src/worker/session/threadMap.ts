import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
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

/**
 * Feishu topic anchor (root message id) → MausBot conversation id, kept in a
 * JSON file so a restarted bridge keeps replying into the same conversation.
 */
export class ThreadMap {
  private links = new Map<string, ThreadLink>()
  private writing: Promise<void> = Promise.resolve()

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw err
    }
    const parsed = JSON.parse(raw) as Partial<ThreadMapFile>
    this.links = new Map()
    for (const [anchor, link] of Object.entries(parsed.links ?? {})) {
      if (link && typeof link.mausbotThreadId === 'string' && link.mausbotThreadId) {
        this.links.set(anchor, link)
      }
    }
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

  private persist(): Promise<void> {
    const snapshot: ThreadMapFile = { version: 1, links: Object.fromEntries(this.links) }
    this.writing = this.writing.catch(() => {}).then(async () => {
      await mkdir(path.dirname(this.file), { recursive: true })
      const tmp = `${this.file}.${process.pid}.tmp`
      await writeFile(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await rename(tmp, this.file)
    })
    return this.writing
  }
}
