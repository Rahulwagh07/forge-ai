import { randomUUID } from 'node:crypto'
import { prisma } from './db'
import { lockNextOwner, lockNextSession } from './queue-eligibility'
import { runnerSlotAvailable, type EnrolledRunnerBoot } from './runner-enrollment'
import { Prisma, type SessionStatus } from './generated/prisma/client'

export interface AttemptLease {
  sessionId: string
  attemptId: string
  generation: number
  workerId: string
  firecracker?: {
    runnerId: string
    bootId: string
    reservationId: string
    expiresAtMs: number
    releaseSha256: string
    endpoint?: string
  }
}

export async function claimSessionAttempt(
  workerId: string,
  leaseMs: number,
  runner?: EnrolledRunnerBoot,
  dockerHostId?: string,
) {
  return prisma.$transaction(async (tx) => {
    if (runner && !(await runnerSlotAvailable(tx, runner))) return null
    const owner = runner ? await lockNextOwner(tx) : undefined
    if (runner && !owner) return null

    const session = await lockNextSession(tx, owner?.id)
    if (!session) return null
    if (owner) {
      await tx.$executeRaw`
        UPDATE "User" SET "lastDispatchAt" = timezone('UTC', clock_timestamp())
        WHERE "id" = ${owner.id}
      `
    }
    const { generation } = await tx.session.update({
      where: { id: session.id },
      data: {
        status: 'RUNNING',
        failureMessage: null,
        generation: { increment: 1 },
        lastActiveAt: new Date(),
      },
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
        sandboxDockerHostId: firecracker ? null : dockerHostId,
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

type AttemptIdentity = { id: string; sessionId: string; generation: number }
type CleanupBinding =
  | { sandboxRunnerId: string; sandboxBootId: string; sandboxReservationId: string }
  | { sandboxRunnerId: null; sandboxDockerHostId: string; sandboxContainerId: string | null }

export function finishCleanup(attempt: AttemptIdentity, binding: CleanupBinding) {
  return prisma.$transaction((tx) => endInterruptedAttempt(tx, attempt, binding))
}

export async function endInterruptedAttempt(
  tx: Prisma.TransactionClient,
  { id, sessionId, generation }: AttemptIdentity,
  cause: CleanupBinding | { terminalReason: string },
) {
  const retired = 'terminalReason' in cause
  const session = await lockSession(tx, { sessionId, generation })
  if (!session) {
    if (retired) throw new Error('Attempt generation changed during retirement')
    return false
  }

  const terminalReason = retired
    ? cause.terminalReason
    : cause.sandboxRunnerId === null
      ? 'local sandbox cleanup confirmed after worker loss'
      : 'runner cleanup confirmed after loss of execution'
  const ended = await tx.sessionAttempt.updateMany({
    where: {
      id,
      sessionId,
      generation,
      ...(retired ? { status: { not: 'ENDED' } } : { status: 'CLEANING', ...cause }),
    },
    data: { status: 'ENDED', endedAt: new Date(), cleanupRetryAt: null, terminalReason },
  })
  if (!ended.count) return false

  const interrupted = session.status === 'RUNNING'
  await tx.session.update({
    where: { id: sessionId },
    data: { sandboxId: null, ...(interrupted ? { status: 'PAUSED', completedAt: null } : {}) },
  })
  if (interrupted) {
    const message = retired ? 'Runner terminated' : 'Worker disconnected'
    await appendSessionEvent(tx, sessionId, generation, 'stream', {
      type: 'status',
      status: 'PAUSED',
      error: `${message}. Resume from the last saved workspace.`,
    })
  }
  await appendSessionEvent(tx, sessionId, generation, 'attempt_ended', {
    status: interrupted ? 'PAUSED' : session.status,
  })
  return true
}

export async function endSessionAttempt(
  lease: AttemptLease,
  reason?: 'runner_capacity' | 'unstarted',
) {
  const unstarted = reason === 'unstarted'
  const cleaning = !!lease.firecracker && !unstarted
  return lockedAttempt(lease, cleaning, async (tx, status) => {
    const [attempt] = await tx.sessionAttempt.updateManyAndReturn({
      where: {
        id: lease.attemptId,
        status: cleaning ? 'CLEANING' : lease.firecracker ? 'RESERVED' : 'EXECUTING',
        ...(unstarted && { sandboxContainerId: null }),
      },
      select: { stopRequestedAt: true },
      data: { status: 'ENDED', endedAt: new Date(), cleanupRetryAt: null, terminalReason: reason },
    })
    if (!attempt) throw new AttemptLeaseLostError()
    if (lease.firecracker) {
      await tx.session.updateMany({
        where: { id: lease.sessionId, sandboxId: lease.attemptId },
        data: { sandboxId: null },
      })
    }
    if (reason && status === 'RUNNING') {
      const rejections = unstarted
        ? 0
        : await tx.sessionAttempt.count({
            where: { sessionId: lease.sessionId, terminalReason: reason },
          })
      if (attempt.stopRequestedAt) {
        status = 'AWAITING_INPUT'
        await tx.session.update({ where: { id: lease.sessionId }, data: { status } })
        await appendSessionEvent(tx, lease.sessionId, lease.generation, 'stream', {
          type: 'status',
          status,
        })
      } else if (rejections <= 3) {
        const backoffMs = unstarted ? 0 : 1000 * 2 ** (rejections - 1)
        status = 'QUEUED'
        await tx.session.update({
          where: { id: lease.sessionId },
          data: {
            status,
            nextEligibleAt: new Date(Date.now() + backoffMs + Math.random() * backoffMs),
          },
        })
        await appendSessionEvent(tx, lease.sessionId, lease.generation, 'queued', {})
      }
    }
    if (status === 'RUNNING') {
      status = 'FAILED'
      await tx.session.update({
        where: { id: lease.sessionId },
        data: {
          status,
          completedAt: new Date(),
          ...(reason && {
            failureMessage: 'Runner capacity remained unavailable. Retry the session.',
          }),
        },
      })
    }
    await appendSessionEvent(tx, lease.sessionId, lease.generation, 'attempt_ended', {
      status,
    })
  })
}

export async function expireQueuedSessions() {
  const message = 'The session expired in the queue. Resume to try again.'
  return prisma.$transaction(async (tx) => {
    const expired = await tx.$queryRaw<{ id: string; generation: number }[]>`
      UPDATE "Session" SET "status"='PAUSED', "failureMessage"=${message}, "completedAt"=NULL
      WHERE "id" IN (
        SELECT s."id" FROM "Session" s
        WHERE s."status"='QUEUED' AND s."publicationId" IS NULL
          AND s."lastActiveAt"<timezone('UTC', now()) - interval '24 hours'
          AND NOT EXISTS (
            SELECT FROM "SessionAttempt" a WHERE a."sessionId"=s."id" AND a."status"<>'ENDED'
          )
        ORDER BY s."lastActiveAt", s."id"
        LIMIT 50 FOR UPDATE OF s SKIP LOCKED
      )
      RETURNING "id", "generation"
    `
    for (const session of expired) {
      await appendSessionEvent(tx, session.id, session.generation, 'stream', {
        type: 'status',
        status: 'PAUSED',
        error: message,
      })
    }
    return expired.length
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

async function lockSession(
  tx: Prisma.TransactionClient,
  { sessionId, generation }: Pick<AttemptIdentity, 'sessionId' | 'generation'>,
) {
  const [session] = await tx.$queryRaw<{ status: SessionStatus }[]>`
    SELECT "status" FROM "Session"
    WHERE "id" = ${sessionId} AND "generation" = ${generation} FOR UPDATE
  `
  return session
}

function lockedAttempt<T>(
  lease: AttemptLease,
  cleaning: boolean,
  write: (tx: Prisma.TransactionClient, status: SessionStatus) => Promise<T>,
) {
  return prisma.$transaction(async (tx) => {
    const session = await lockSession(tx, lease)
    if (!session) throw new AttemptLeaseLostError()

    const attempt = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "SessionAttempt"
      WHERE "id" = ${lease.attemptId}::uuid
        AND "sessionId" = ${lease.sessionId}
        AND "generation" = ${lease.generation}
        AND "workerId" = ${lease.workerId}
        AND ${cleaning ? Prisma.sql`"status"='CLEANING'` : Prisma.sql`"status" IN ('RESERVED','BOOTING','EXECUTING')`}
        AND "leaseExpiresAt" > timezone('UTC', clock_timestamp())
      FOR UPDATE
    `
    if (attempt.length === 0) throw new AttemptLeaseLostError()

    const result = await write(tx, session.status)
    const [stillValid] = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "SessionAttempt"
      WHERE "id" = ${lease.attemptId}::uuid
        AND "leaseExpiresAt" > timezone('UTC', clock_timestamp())
    `
    if (!stillValid) throw new AttemptLeaseLostError()
    return result
  })
}
