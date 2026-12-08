import { runService } from './service'

await runService(process.env, {}, {
  exit: (code) => process.exit(code),
  error: (line) => console.error(line),
  onSignal: (signal, handler) => {
    process.once(signal, handler)
  }
})
