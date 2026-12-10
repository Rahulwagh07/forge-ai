import { prisma } from './db'
import type { Prisma } from './generated/prisma/client'

export interface AttemptLease {
  sessionId: string
  attemptId: string
  generation: number
  workerId: string
}

export class AttemptLeaseLostError extends Error {
  constructor() {
    super('Session attempt lease is no longer current')
    this.name = 'AttemptLeaseLostError'
  }
}

export async function appendSessionEvent(
  tx: Prisma.TransactionClient,
  sessionId: string,
  generation: number | null,
  kind: string,
  payload: Prisma.InputJsonValue,
) {
  const { eventSequence } = await tx.session.update({
    where: { id: sessionId },
    data: { eventSequence: { increment: 1 } },
    select: { eventSequence: true },
  })
  return tx.sessionEvent.create({
    data: { sessionId, sequence: eventSequence, generation, kind, payload },
  })
}

// All attempt writers lock the parent session before touching the attempt.
// Operations inside the callback must be bounded database work only.
export async function withAttemptLease<T>(
  lease: AttemptLease,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    const session = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "Session"
      WHERE "id" = ${lease.sessionId} AND "generation" = ${lease.generation}
      FOR UPDATE
    `
    if (session.length === 0) throw new AttemptLeaseLostError()

    const attempt = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "SessionAttempt"
      WHERE "id" = ${lease.attemptId}::uuid
        AND "sessionId" = ${lease.sessionId}
        AND "generation" = ${lease.generation}
        AND "workerId" = ${lease.workerId}
        AND "status" <> 'ENDED'
        AND "leaseExpiresAt" > timezone('UTC', clock_timestamp())
      FOR UPDATE
    `
    if (attempt.length === 0) throw new AttemptLeaseLostError()

    return write(tx)
  })
}
