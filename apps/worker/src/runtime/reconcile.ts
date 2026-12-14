import type { SandboxProvider } from '@repo/sandbox'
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
  provider: Pick<SandboxProvider, 'listSandboxes' | 'destroySandbox'>,
) {
  const rows = await prisma.$queryRaw<
    {
      id: string
      sessionId: string
      generation: number
      sandboxDockerHostId: string | null
      sandboxContainerId: string | null
      sandboxId: string | null
    }[]
  >`
    SELECT a."id",a."sessionId",a."generation",a."sandboxDockerHostId",
      a."sandboxContainerId",s."sandboxId"
    FROM "SessionAttempt" a JOIN "Session" s
      ON s."id"=a."sessionId" AND s."generation"=a."generation"
    WHERE a."sandboxRunnerId" IS NULL AND a."status"<>'ENDED'
      AND (a."sandboxDockerHostId"=${dockerHostId} OR a."sandboxDockerHostId" IS NULL)
      AND a."leaseExpiresAt"<=timezone('UTC',clock_timestamp())
      AND (a."cleanupRetryAt" IS NULL OR a."cleanupRetryAt"<=timezone('UTC',clock_timestamp()))
  `
  let recovered = false
  for (const row of rows) {
    let containerId = row.sandboxContainerId
    if (!containerId || !row.sandboxDockerHostId) {
      // Docker applies labels at creation, before start and clone. Older workers
      // only labeled the session and may have saved a short ID on Session.
      const savedId = containerId ?? (row.sandboxDockerHostId ? null : row.sandboxId)
      const inventory = await provider.listSandboxes().catch(() => null)
      if (!inventory) continue
      const local = inventory.filter((box) => box.sessionId === row.sessionId)
      const exact = local.filter((box) => box.attemptId === row.id)
      const candidates = exact.length
        ? exact
        : local.filter((box) => !box.attemptId && (!savedId || box.id.startsWith(savedId)))
      // A different daemon cannot confirm absence of a known legacy sandbox.
      if (savedId && !candidates.length) continue
      if (candidates.length > 1) continue
      containerId = candidates[0]?.id ?? null
    }

    // Recheck after discovery. A slower sweep must never delete a container
    // from a subsequent generation. Pin the exact target for cleanup retries.
    const reserved = await prisma.$executeRaw`
      UPDATE "SessionAttempt" a SET "status"='CLEANING',
        "sandboxDockerHostId"=${dockerHostId}, "sandboxContainerId"=${containerId},
        "cleanupRetryAt"=timezone('UTC',clock_timestamp()) + interval '30 seconds'
      FROM "Session" s
      WHERE a."id"=${row.id}::uuid AND a."sessionId"=s."id" AND a."generation"=s."generation"
        AND a."sandboxRunnerId" IS NULL AND a."status"<>'ENDED'
        AND a."sandboxDockerHostId" IS NOT DISTINCT FROM ${row.sandboxDockerHostId}
        AND a."sandboxContainerId" IS NOT DISTINCT FROM ${row.sandboxContainerId}
        AND a."leaseExpiresAt"<=timezone('UTC',clock_timestamp())
        AND (a."cleanupRetryAt" IS NULL OR a."cleanupRetryAt"<=timezone('UTC',clock_timestamp()))
    `
    if (!reserved) continue
    try {
      if (containerId) await provider.destroySandbox(containerId)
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
          sandboxContainerId: containerId,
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
