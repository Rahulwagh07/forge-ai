import { appendSessionEvent, type Prisma } from '@repo/db'
import { PubSub } from '@repo/redis'
import { redactFor } from './redaction.ts'
import { requireAttempt, writeAttempt } from './attempt.ts'

const pubsub = new PubSub()

export async function publishEvent(
  sessionId: string,
  event: Record<string, unknown>,
): Promise<void> {
  if (event.type === 'step_delta' || event.type === 'terminal_output') {
    const { generation } = requireAttempt(sessionId)
    await pubsub.publish(`session:${sessionId}:events`, {
      type: 'live',
      generation,
      payload: redactFor(sessionId, event),
    })
    return
  }
  await commitProgress(sessionId, event)
}

export async function commitProgress(
  sessionId: string,
  event: Record<string, unknown>,
  write?: (tx: Prisma.TransactionClient) => Promise<unknown>,
): Promise<void> {
  const { generation } = requireAttempt(sessionId)
  await writeAttempt(sessionId, async (tx) => {
    await write?.(tx)
    await appendSessionEvent(tx, sessionId, generation, 'stream', toJsonValue(sessionId, event))
  })
  await pubsub.publish(`session:${sessionId}:events`, { type: 'committed' })
}

export function toJsonValue(sessionId: string, value: object): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(redactFor(sessionId, value))) as Prisma.InputJsonValue
}
