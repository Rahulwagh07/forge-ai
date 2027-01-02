import 'dotenv/config'

import { Consumer } from './runtime/consumer.ts'
import { log } from './runtime/log.ts'

const consumer = new Consumer()

const shutdown = () => {
  log.info('worker shutting down')
  consumer.stop()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

try {
  await consumer.start()
  process.exit(0)
} catch (error) {
  log.error('worker fatal error', { error: error instanceof Error ? error.message : String(error) })
  process.exit(1)
}
