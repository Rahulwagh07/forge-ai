import { randomUUID } from 'node:crypto'
import { prisma } from './db'
import { Prisma } from './generated/prisma/client'

export interface AttemptLease {
  sessionId: string
  attemptId: string
  generation: number
  workerId: string
  firecracker?: { runnerId: string; bootId: string; reservationId: string; expiresAtMs: number }
}

export async function claimSessionAttempt(
  workerId: string,
  leaseMs: number,
  runner?: { runnerId: string; bootId: string; releaseSha256: string },
) {
  return prisma.$transaction(async (tx) => {
    if (runner) {
      const [slot] = await tx.$queryRaw<{ available: boolean }[]>`
        WITH runner_lock AS MATERIALIZED (
          SELECT pg_try_advisory_xact_lock(hashtextextended(${runner.runnerId}::text, 0)) AS acquired
        )
        SELECT acquired AND NOT EXISTS (
          SELECT 1 FROM "SessionAttempt"
          WHERE "sandboxRunnerId" = ${runner.runnerId}::uuid AND "status" <> 'ENDED'
        ) AS available FROM runner_lock
      `
      if (!slot?.available) return null
    }
    const authorized = Prisma.sql`EXISTS (
      SELECT FROM "Repo" r JOIN "GithubInstallation" i ON i."id"=r."installationId"
      WHERE r."id"=s."repoId" AND r."removedAt" IS NULL
        AND i."userId"=s."userId" AND i."revokedAt" IS NULL
    )`
    // Hold the owner lock through reservation and recheck the active cap
    // in a separate statement after acquiring the lock.
    const [owner] = runner
      ? await tx.$queryRaw<{ id: string }[]>`
      SELECT u."id" FROM "User" u
      JOIN (
        SELECT DISTINCT ON (s."userId") s."userId",s."createdAt",s."id" FROM "Session" s
        WHERE s."status"='QUEUED'
          AND s."publicationId" IS NULL AND ${authorized} AND s."nextEligibleAt"<=timezone('UTC',now())
        ORDER BY s."userId",s."createdAt",s."id"
      ) q ON q."userId"=u."id"
      WHERE NOT EXISTS (
        SELECT FROM "SessionAttempt" a JOIN "Session" active ON active."id"=a."sessionId"
        WHERE active."userId"=u."id" AND a."status"<>'ENDED'
      )
      ORDER BY u."lastDispatchAt" NULLS FIRST,q."createdAt",q."id"
      LIMIT 1 FOR UPDATE OF u SKIP LOCKED
    `
      : []
    if (runner && !owner) return null
    const scope = owner ? Prisma.sql`s."userId"=${owner.id}` : Prisma.sql`TRUE`
    const activeScope = owner
      ? Prisma.sql`active."userId"=${owner.id}`
      : Prisma.sql`active."id"=s."id"`
    const [session] = await tx.$queryRaw<{ id: string }[]>`
      SELECT s."id" FROM "Session" s
      WHERE s."status" = 'QUEUED' AND s."publicationId" IS NULL AND ${scope} AND ${authorized}
        AND s."nextEligibleAt" <= timezone('UTC', clock_timestamp())
        AND NOT EXISTS (
          SELECT FROM "SessionAttempt" a JOIN "Session" active ON active."id"=a."sessionId"
          WHERE ${activeScope} AND a."status" <> 'ENDED'
        )
      ORDER BY s."createdAt", s."id"
      LIMIT 1 FOR UPDATE OF s SKIP LOCKED
    `
    if (!session) return null
    if (owner)
      await tx.$executeRaw`UPDATE "User" SET "lastDispatchAt"=timezone('UTC',clock_timestamp()) WHERE "id"=${owner.id}`
    const { generation } = await tx.session.update({
      where: { id: session.id },
      data: { status: 'RUNNING', generation: { increment: 1 }, lastActiveAt: new Date() },
      select: { generation: true },
    })
    const [clock] = await tx.$queryRaw<{ expiry: Date }[]>`
      SELECT timezone('UTC', clock_timestamp()) + ${leaseMs} * interval '1 millisecond' AS expiry
    `
    if (!clock) throw new Error('Could not determine lease expiry')
    const firecracker = runner && {
      ...runner,
      reservationId: randomUUID(),
      expiresAtMs: clock.expiry.getTime(),
    }
    const attempt = await tx.sessionAttempt.create({
      data: {
        sessionId: session.id,
        generation,
        workerId,
        leaseExpiresAt: clock.expiry,
        status: firecracker ? 'RESERVED' : 'EXECUTING',
        ...(firecracker && {
          sandboxRunnerId: firecracker.runnerId,
          sandboxReleaseSha256: firecracker.releaseSha256,
          sandboxBootId: firecracker.bootId,
          sandboxReservationId: firecracker.reservationId,
        }),
      },
      select: { id: true },
    })
    await appendSessionEvent(tx, session.id, generation, 'attempt_started', {})
    return {
      lease: { sessionId: session.id, attemptId: attempt.id, generation, workerId, firecracker },
    }
  })
}

export async function endSessionAttempt(lease: AttemptLease) {
  return lockedAttempt(lease, true, async (tx) => {
    const completed = await tx.sessionAttempt.updateMany({
      where: { id: lease.attemptId, status: lease.firecracker ? 'CLEANING' : 'EXECUTING' },
      data: { status: 'ENDED', endedAt: new Date(), cleanupRetryAt: null },
    })
    if (completed.count !== 1) throw new AttemptLeaseLostError()
    if (lease.firecracker) {
      await tx.session.updateMany({
        where: { id: lease.sessionId, sandboxId: lease.attemptId },
        data: { sandboxId: null },
      })
    }
    const session = await tx.session.findUniqueOrThrow({
      where: { id: lease.sessionId },
      select: { status: true },
    })
    if (session.status === 'RUNNING') {
      await tx.session.update({
        where: { id: lease.sessionId },
        data: { status: 'FAILED', completedAt: new Date() },
      })
    }
    await appendSessionEvent(tx, lease.sessionId, lease.generation, 'attempt_ended', {
      status: session.status === 'RUNNING' ? 'FAILED' : session.status,
    })
  })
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
  await tx.$executeRaw`
    WITH cursor AS (
      UPDATE "Session" SET "eventSequence" = "eventSequence" + 1
      WHERE "id" = ${sessionId} RETURNING "id", "eventSequence"
    )
    INSERT INTO "SessionEvent" ("sessionId", "sequence", "generation", "kind", "payload")
    SELECT "id", "eventSequence", ${generation}::integer, ${kind}, ${JSON.stringify(payload)}::jsonb
    FROM cursor
  `
}

// All attempt writers lock the parent session before touching the attempt.
// Operations inside the callback must be bounded database work only.
export async function withAttemptLease<T>(
  lease: AttemptLease,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return lockedAttempt(lease, false, write)
}

function lockedAttempt<T>(
  lease: AttemptLease,
  ending: boolean,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
) {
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
        AND ${ending && lease.firecracker ? Prisma.sql`"status"='CLEANING'` : Prisma.sql`"status" IN ('RESERVED','BOOTING','EXECUTING')`}
        AND "leaseExpiresAt" > timezone('UTC', clock_timestamp())
      FOR UPDATE
    `
    if (attempt.length === 0) throw new AttemptLeaseLostError()

    const result = await write(tx)
    const [stillValid] = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "SessionAttempt"
      WHERE "id" = ${lease.attemptId}::uuid
        AND "leaseExpiresAt" > timezone('UTC', clock_timestamp())
    `
    if (!stillValid) throw new AttemptLeaseLostError()
    return result
  })
}
