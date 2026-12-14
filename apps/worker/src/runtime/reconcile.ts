import { prisma, appendSessionEvent } from '@repo/db'

export interface RunnerHost {
  runner: { runnerId: string; bootId: string }
  cleanup: (
    attemptId: string,
    reservationId: string,
    generation: number,
    runnerId: string,
    bootId: string,
  ) => Promise<void>
}

export async function reconcileRunner(host: RunnerHost) {
  const { runnerId, bootId } = host.runner
  // The retry timestamp limits competing reconcilers. It never grants execution.
  const [row] = await prisma.$queryRaw<
    { id: string; sessionId: string; generation: number; sandboxReservationId: string }[]
  >`
   UPDATE "SessionAttempt" SET "status"='CLEANING',
     "cleanupRetryAt"=timezone('UTC',clock_timestamp()) + interval '30 seconds'
   WHERE "sandboxRunnerId"=${runnerId}::uuid AND "sandboxBootId"=${bootId}::uuid
     AND "status"<>'ENDED'
     AND ("status"='CLEANING' OR "leaseExpiresAt"<=timezone('UTC',clock_timestamp()))
     AND ("cleanupRetryAt" IS NULL OR "cleanupRetryAt"<=timezone('UTC',clock_timestamp()))
   RETURNING "id","sessionId","generation","sandboxReservationId"
 `
  if (!row) return false
  await host.cleanup(row.id, row.sandboxReservationId, row.generation, runnerId, bootId)
  return prisma.$transaction(async (tx) => {
    const [session] = await tx.$queryRaw<{ status: string }[]>`
 SELECT "status" FROM "Session" WHERE "id"=${row.sessionId} AND "generation"=${row.generation} FOR UPDATE
 `
    if (!session) return false
    const ended = await tx.sessionAttempt.updateMany({
      where: {
        id: row.id,
        sessionId: row.sessionId,
        generation: row.generation,
        status: 'CLEANING',
        sandboxRunnerId: runnerId,
        sandboxBootId: bootId,
        sandboxReservationId: row.sandboxReservationId,
      },
      data: {
        status: 'ENDED',
        endedAt: new Date(),
        cleanupRetryAt: null,
        terminalReason: 'runner cleanup confirmed after loss of execution',
      },
    })
    if (!ended.count) return false
    const interrupted = session.status === 'RUNNING'
    await tx.session.update({
      where: { id: row.sessionId },
      data: { sandboxId: null, ...(interrupted ? { status: 'PAUSED', completedAt: null } : {}) },
    })
    if (interrupted)
      await appendSessionEvent(tx, row.sessionId, row.generation, 'stream', {
        type: 'status',
        status: 'PAUSED',
        error: 'Worker disconnected. Resume from the last saved workspace.',
      })
    await appendSessionEvent(tx, row.sessionId, row.generation, 'attempt_ended', {
      status: interrupted ? 'PAUSED' : session.status,
    })
    return true
  })
}

/**
 * Recovers docker attempts whose worker disappeared. The attempt is only ended
 * after the local sandbox cleanup is confirmed; an unconfirmed cleanup keeps
 * the row in CLEANING so the next sweep retries instead of releasing the lease.
 */
export async function reconcileLocalAttempts(
  dockerHostId: string,
  destroy: (sandboxId: string) => Promise<void>,
) {
  const rows = await prisma.$queryRaw<
    { id: string; sessionId: string; generation: number; sandboxContainerId: string }[]
  >`
    UPDATE "SessionAttempt" a SET "status"='CLEANING',
      "cleanupRetryAt"=timezone('UTC',clock_timestamp()) + interval '30 seconds'
    FROM "Session" s
    WHERE s."id"=a."sessionId" AND s."generation"=a."generation"
      AND a."sandboxRunnerId" IS NULL AND a."status"<>'ENDED'
      AND a."sandboxDockerHostId"=${dockerHostId}
      AND a."sandboxContainerId" IS NOT NULL
      AND a."leaseExpiresAt"<=timezone('UTC',clock_timestamp())
      AND (a."status"<>'CLEANING' OR a."cleanupRetryAt" IS NULL
        OR a."cleanupRetryAt"<=timezone('UTC',clock_timestamp()))
    RETURNING a."id",a."sessionId",a."generation",a."sandboxContainerId"
  `
  let recovered = false
  for (const row of rows) {
    try {
      await destroy(row.sandboxContainerId)
    } catch {
      continue
    }
    const ended = await prisma.$transaction(async (tx) => {
      const [session] = await tx.$queryRaw<{ status: string }[]>`
 SELECT "status" FROM "Session" WHERE "id"=${row.sessionId} AND "generation"=${row.generation} FOR UPDATE
 `
      if (!session) return false
      const done = await tx.sessionAttempt.updateMany({
        where: {
          id: row.id,
          sessionId: row.sessionId,
          generation: row.generation,
          status: 'CLEANING',
          sandboxRunnerId: null,
          sandboxDockerHostId: dockerHostId,
          sandboxContainerId: row.sandboxContainerId,
        },
        data: {
          status: 'ENDED',
          endedAt: new Date(),
          cleanupRetryAt: null,
          terminalReason: 'local sandbox cleanup confirmed after worker loss',
        },
      })
      if (!done.count) return false
      const interrupted = session.status === 'RUNNING'
      await tx.session.update({
        where: { id: row.sessionId },
        data: { sandboxId: null, ...(interrupted ? { status: 'PAUSED', completedAt: null } : {}) },
      })
      if (interrupted)
        await appendSessionEvent(tx, row.sessionId, row.generation, 'stream', {
          type: 'status',
          status: 'PAUSED',
          error: 'Worker disconnected. Resume from the last saved workspace.',
        })
      await appendSessionEvent(tx, row.sessionId, row.generation, 'attempt_ended', {
        status: interrupted ? 'PAUSED' : session.status,
      })
      return true
    })
    recovered ||= ended
  }
  return recovered
}
