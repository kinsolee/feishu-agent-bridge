import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export interface FakeReply {
  exit: number
  stdout?: unknown
  stderr?: string
  /** Milliseconds the fake CLI waits before answering. */
  delayMs?: number
}

/** verb → replies used in order; the last one repeats. */
export type FakeScript = Record<string, FakeReply[]>

export interface FakeCall {
  args: string[]
  stdin: string
}

export interface FakeMausbot {
  binaryPath: string
  dir: string
  calls(): Promise<FakeCall[]>
  setScript(script: FakeScript): Promise<void>
}

/**
 * A stand-in `openmausbot` executable: it answers from a script file and logs
 * every call, so tests exercise the real spawn path without the real CLI.
 */
export async function createFakeMausbot(script: FakeScript): Promise<FakeMausbot> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fake-openmausbot-'))
  const scriptFile = path.join(dir, 'script.json')
  const logFile = path.join(dir, 'calls.jsonl')
  const counterFile = path.join(dir, 'counters.json')
  // .cjs keeps the script CommonJS even if TMPDIR sits under a "type": "module" package.
  const binaryPath = path.join(dir, 'openmausbot.cjs')
  const source = `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
let stdin = ''
try { stdin = fs.readFileSync(0, 'utf8') } catch {}
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdin }) + '\\n')
const script = JSON.parse(fs.readFileSync(${JSON.stringify(scriptFile)}, 'utf8'))
let counters = {}
try { counters = JSON.parse(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) } catch {}
const verb = args[0]
const replies = script[verb] || [{ exit: 2, stderr: 'fake openmausbot: no script for ' + verb }]
const n = counters[verb] || 0
counters[verb] = n + 1
fs.writeFileSync(${JSON.stringify(counterFile)}, JSON.stringify(counters))
const reply = replies[Math.min(n, replies.length - 1)]
if (reply.delayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, reply.delayMs)
if (reply.stdout !== undefined) process.stdout.write(typeof reply.stdout === 'string' ? reply.stdout : JSON.stringify(reply.stdout, null, 2) + '\\n')
if (reply.stderr) process.stderr.write(reply.stderr + '\\n')
process.exit(reply.exit)
`
  await writeFile(binaryPath, source, 'utf8')
  await chmod(binaryPath, 0o755)
  await writeFile(scriptFile, JSON.stringify(script), 'utf8')
  return {
    binaryPath,
    dir,
    async calls() {
      const text = await readFile(logFile, 'utf8').catch(() => '')
      return text
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeCall)
    },
    async setScript(next) {
      await writeFile(scriptFile, JSON.stringify(next), 'utf8')
      await writeFile(counterFile, '{}', 'utf8')
    }
  }
}

export const BOT_ID = 'bot-chief-1'

export function sentDoc(taskId: string, at: number): unknown {
  return { taskId, at, since: at, queued: false }
}

export function waitDoc(taskId: string, messages: unknown[]): unknown {
  return { status: 'settled', state: 'completed', targetType: 'bot', targetId: BOT_ID, taskId, messages }
}
