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
