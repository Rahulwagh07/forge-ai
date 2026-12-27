import { AsyncLocalStorage } from 'node:async_hooks'
import {
  AttemptLeaseLostError,
  Prisma,
  prisma,
  withAttemptLease,
  type AttemptLease,
} from '@repo/db'

const attempts = new AsyncLocalStorage<{ lease: AttemptLease; isValid: () => boolean }>()

export function runWithAttempt<T>(
  lease: AttemptLease,
  isValid: () => boolean,
  run: () => Promise<T>,
): Promise<T> {
  return attempts.run({ lease, isValid }, run)
}

export function requireAttempt(sessionId: string) {
  const attempt = attempts.getStore()
  if (!attempt || !attempt.isValid() || attempt.lease.sessionId !== sessionId) {
    throw new AttemptLeaseLostError()
  }
  return attempt.lease
}

export function writeAttempt<T>(
  sessionId: string,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return withAttemptLease(requireAttempt(sessionId), write)
}

const sessionRepository = Prisma.sql`
  "Session" s
  JOIN "Repo" r ON r."id" = s."repoId"
  JOIN "GithubInstallation" i ON i."id" = r."installationId"
`

const hasRepositoryAccess = Prisma.sql`
  i."userId" = s."userId" AND i."revokedAt" IS NULL AND r."removedAt" IS NULL
`

function liveWorkerAttempts(workerId: string, attemptIds: string[]) {
  if (!attemptIds.length) return Prisma.sql`FALSE`
  const ids = attemptIds.map((id) => Prisma.sql`${id}::uuid`)
  return Prisma.sql`
    a."id" IN (${Prisma.join(ids)}) AND a."workerId" = ${workerId}
    AND a."status" IN ('RESERVED', 'BOOTING', 'EXECUTING')
    AND a."leaseExpiresAt" > timezone('UTC', clock_timestamp())
  `
}

export function assertActiveAttempt(sessionId: string): Promise<void> {
  return writeAttempt(sessionId, async (tx) => {
    const [owned] = await tx.$queryRaw<{ id: string }[]>`
      SELECT s."id" FROM ${sessionRepository}
      WHERE s."id" = ${sessionId} AND ${hasRepositoryAccess}
    `
    if (!owned) throw new AttemptLeaseLostError()
  })
}

export const cleanupRetryAt = Prisma.sql`timezone('UTC', clock_timestamp()) + interval '30 seconds'`

export function beginAttemptCleanup(lease: AttemptLease) {
  return withAttemptLease(
    lease,
    (tx) => tx.$executeRaw`
    UPDATE "SessionAttempt"
    SET "status" = 'CLEANING', "cleanupRetryAt" = ${cleanupRetryAt}
    WHERE "id" = ${lease.attemptId}::uuid
  `,
  )
}

export async function requireAttemptCleanup(sessionId: string) {
  const { attemptId } = requireAttempt(sessionId)
  await writeAttempt(sessionId, (tx) =>
    tx.sessionAttempt.update({
      where: { id: attemptId },
      data: { status: 'CLEANING', terminalReason: 'sandbox cleanup unconfirmed' },
    }),
  )
}

export function readAttemptControls(workerId: string, attemptIds: string[]) {
  return prisma.$queryRaw<{ id: string; shouldStop: boolean }[]>`
    SELECT a."id", (a."stopRequestedAt" IS NOT NULL OR NOT (${hasRepositoryAccess})) AS "shouldStop"
    FROM ${sessionRepository}
    JOIN "SessionAttempt" a ON a."sessionId" = s."id" AND a."generation" = s."generation"
    WHERE ${liveWorkerAttempts(workerId, attemptIds)}
  `
}

export function renewAttemptLeases(workerId: string, attemptIds: string[], leaseMs: number) {
  return prisma.$queryRaw<{ id: string; expiresAt: Date }[]>`
    UPDATE "SessionAttempt" a
    SET "leaseExpiresAt" = timezone('UTC', clock_timestamp()) + ${leaseMs} * interval '1 millisecond'
    FROM ${sessionRepository}
    WHERE a."sessionId" = s."id" AND a."generation" = s."generation"
      AND ${hasRepositoryAccess}
      AND ${liveWorkerAttempts(workerId, attemptIds)}
    RETURNING a."id", a."leaseExpiresAt" AS "expiresAt"
  `
}
