import { startBridge, StartupError } from './service'

try {
  const bridge = await startBridge(process.env)
  const shutdown = (signal: string) => {
    console.error(`[feishu-bridge] ${signal} received, stopping.`)
    bridge.stop()
    process.exit(0)
  }
  process.once('SIGINT', () => shutdown('SIGINT'))
  process.once('SIGTERM', () => shutdown('SIGTERM'))
} catch (err) {
  const message = err instanceof StartupError ? err.message : 'Unexpected startup error; see the log above.'
  if (!(err instanceof StartupError)) console.error('[feishu-bridge]', err instanceof Error ? err.name : typeof err)
  console.error(`[feishu-bridge] ${message}`)
  process.exit(1)
}
