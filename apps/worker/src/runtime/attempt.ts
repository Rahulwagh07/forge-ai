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

export function assertActiveAttempt(sessionId: string): Promise<void> {
  return writeAttempt(sessionId, async (tx) => {
    const [owned] = await tx.$queryRaw<{ id: string }[]>`
      SELECT s."id" FROM "Session" s
      JOIN "Repo" r ON r."id" = s."repoId"
      JOIN "GithubInstallation" i ON i."id" = r."installationId"
      WHERE s."id" = ${sessionId} AND i."userId" = s."userId"
        AND r."removedAt" IS NULL AND i."revokedAt" IS NULL
    `
    if (!owned) throw new AttemptLeaseLostError()
  })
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
    SELECT a."id", (a."stopRequestedAt" IS NOT NULL OR i."userId" <> s."userId"
      OR i."revokedAt" IS NOT NULL OR r."removedAt" IS NOT NULL) AS "shouldStop"
    FROM "SessionAttempt" a
    JOIN "Session" s ON s."id" = a."sessionId" AND s."generation" = a."generation"
    JOIN "Repo" r ON r."id" = s."repoId"
    JOIN "GithubInstallation" i ON i."id" = r."installationId"
    WHERE a."id" IN (${Prisma.join(attemptIds.map((id) => Prisma.sql`${id}::uuid`))})
      AND a."workerId" = ${workerId}
      AND a."status" IN ('RESERVED','BOOTING','EXECUTING')
      AND a."leaseExpiresAt" > timezone('UTC', clock_timestamp())
  `
}

export function renewAttemptLeases(workerId: string, attemptIds: string[], leaseMs: number) {
  return prisma.$queryRaw<{ id: string; expiresAt: Date }[]>`
    UPDATE "SessionAttempt" a
    SET "leaseExpiresAt" = timezone('UTC', clock_timestamp()) + ${leaseMs} * interval '1 millisecond'
    FROM "Session" s JOIN "Repo" r ON r."id"=s."repoId"
      JOIN "GithubInstallation" i ON i."id"=r."installationId"
    WHERE i."userId"=s."userId" AND i."revokedAt" IS NULL AND r."removedAt" IS NULL
      AND a."id" IN (${Prisma.join(attemptIds.map((id) => Prisma.sql`${id}::uuid`))})
      AND a."workerId" = ${workerId}
      AND a."sessionId" = s."id" AND a."generation" = s."generation"
      AND a."status" IN ('RESERVED','BOOTING','EXECUTING')
      AND a."leaseExpiresAt" > timezone('UTC', clock_timestamp())
    RETURNING a."id", a."leaseExpiresAt" AS "expiresAt"
  `
}
