import { spawn } from 'cross-spawn'
import which from 'which'
import { readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

let cachedExtraDirs: string[] | null = null

async function getExtraPathDirs(): Promise<string[]> {
  if (cachedExtraDirs) return cachedExtraDirs
  const home = os.homedir()
  const dirs: string[] = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.cargo', 'bin')
  ]

  if (process.platform !== 'win32') {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin')
  }

  // Check nvm node bins
  try {
    const nvmBase = path.join(home, '.nvm', 'versions', 'node')
    const versions = await readdir(nvmBase)
    for (const v of versions.sort().reverse()) {
      dirs.push(path.join(nvmBase, v, 'bin'))
    }
  } catch {
    // No nvm
  }

  cachedExtraDirs = dirs
  return dirs
}

function getEnvPathKey(env: NodeJS.ProcessEnv): string {
  if (process.platform !== 'win32') return 'PATH'
  return Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH'
}

export async function buildAugmentedEnv(): Promise<NodeJS.ProcessEnv> {
  const extra = await getExtraPathDirs()
  const pathKey = getEnvPathKey(process.env)
  const current = (process.env[pathKey] || process.env.PATH || '').split(path.delimiter).filter(Boolean)
  const merged = [...current]
  for (const d of extra) {
    if (!merged.includes(d)) merged.push(d)
  }
  return {
    ...process.env,
    [pathKey]: merged.join(path.delimiter)
  }
}

function isExplicitPath(binaryName: string): boolean {
  return path.isAbsolute(binaryName) || binaryName.includes('/') || binaryName.includes('\\')
}

/**
 * Resolves a command to an executable path. `which` handles PATHEXT (`.exe`/`.cmd`/...)
 * on Windows; explicit paths are checked directly instead of being joined onto PATH dirs.
 */
export async function findBinary(binaryName: string): Promise<string | null> {
  const cleaned = binaryName.trim().replace(/^["']|["']$/g, '')
  if (!cleaned) return null
  const env = await buildAugmentedEnv()
  const found = await which(cleaned, {
    path: env[getEnvPathKey(env)] || '',
    ...(process.platform === 'win32' && env.PATHEXT ? { pathExt: env.PATHEXT } : {}),
    nothrow: true
  })
  if (!found) return null
  if (!isExplicitPath(cleaned)) return found
  const info = await stat(found).catch(() => null)
  return info?.isFile() ? found : null
}

export interface SpawnCliOptions {
  binaryPath: string
  args: string[]
  cwd?: string
  stdinText?: string
  signal: AbortSignal
  onStdoutLine?: (line: string) => void
  onStderrLine?: (line: string) => void
}

export interface SpawnCliResult {
  stdout: string
  stderr: string
  exitCode: number | null
  aborted: boolean
}

export async function spawnCli(opts: SpawnCliOptions): Promise<SpawnCliResult> {
  const env = await buildAugmentedEnv()

  return new Promise<SpawnCliResult>((resolve, reject) => {
    if (opts.signal.aborted) {
      resolve({ stdout: '', stderr: 'Aborted before start', exitCode: null, aborted: true })
      return
    }

    const child = spawn(opts.binaryPath, opts.args, {
      cwd: opts.cwd || os.homedir(),
      env,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    let stdout = ''
    let stderr = ''
    let outBuf = ''
    let errBuf = ''
    let aborted = false
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const onAbort = () => {
      aborted = true
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Ignore
        }
      }, 3000)
    }

    opts.signal.addEventListener('abort', onAbort, { once: true })

    child.stdout.on('data', (chunk: Buffer) => {
      const str = chunk.toString('utf8')
      stdout += str
      if (opts.onStdoutLine) {
        outBuf += str
        let idx: number
        while ((idx = outBuf.indexOf('\n')) !== -1) {
          const line = outBuf.slice(0, idx).replace(/\r$/, '')
          outBuf = outBuf.slice(idx + 1)
          opts.onStdoutLine(line)
        }
      }
    })

    child.stderr.on('data', (chunk: Buffer) => {
      const str = chunk.toString('utf8')
      stderr += str
      if (opts.onStderrLine) {
        errBuf += str
        let idx: number
        while ((idx = errBuf.indexOf('\n')) !== -1) {
          const line = errBuf.slice(0, idx).replace(/\r$/, '')
          errBuf = errBuf.slice(idx + 1)
          opts.onStderrLine(line)
        }
      }
    })

    child.on('error', (err) => {
      opts.signal.removeEventListener('abort', onAbort)
      if (killTimer) clearTimeout(killTimer)
      reject(err)
    })

    child.on('close', (code) => {
      opts.signal.removeEventListener('abort', onAbort)
      if (killTimer) clearTimeout(killTimer)
      if (opts.onStdoutLine && outBuf.length > 0) opts.onStdoutLine(outBuf)
      if (opts.onStderrLine && errBuf.length > 0) opts.onStderrLine(errBuf)
      resolve({ stdout, stderr, exitCode: code, aborted })
    })

    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText)
    }
    child.stdin.end()
  })
}

export async function probeVersion(binaryPath: string): Promise<string | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 4000)
  try {
    const res = await spawnCli({
      binaryPath,
      args: ['--version'],
      signal: controller.signal
    })
    const firstLine = (res.stdout || res.stderr).trim().split('\n')[0]?.trim()
    return firstLine || undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
