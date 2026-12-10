import { AsyncLocalStorage } from 'node:async_hooks'
import {
  AttemptLeaseLostError,
  prisma,
  withAttemptLease,
  type AttemptLease,
  type Prisma,
} from '@repo/db'

const attempts = new AsyncLocalStorage<{ lease: AttemptLease; isValid: () => boolean }>()

export function runWithAttempt<T>(
  lease: AttemptLease,
  isValid: () => boolean,
  run: () => Promise<T>,
): Promise<T> {
  return attempts.run({ lease, isValid }, run)
}

function requireAttempt(sessionId: string) {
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

export async function isAttemptStopped(sessionId: string): Promise<boolean> {
  const { attemptId, generation, workerId } = requireAttempt(sessionId)
  const [attempt] = await prisma.$queryRaw<{ stopRequestedAt: Date | null }[]>`
    SELECT a."stopRequestedAt" FROM "SessionAttempt" a
    JOIN "Session" s ON s."id" = a."sessionId" AND s."generation" = a."generation"
    JOIN "Repo" r ON r."id" = s."repoId"
    JOIN "GithubInstallation" i ON i."id" = r."installationId"
    WHERE a."id" = ${attemptId}::uuid AND a."sessionId" = ${sessionId}
      AND a."generation" = ${generation} AND a."workerId" = ${workerId}
      AND a."status" <> 'ENDED'
      AND a."leaseExpiresAt" > timezone('UTC', clock_timestamp())
      AND i."userId" = s."userId" AND i."revokedAt" IS NULL AND r."removedAt" IS NULL
  `
  return !attempt || attempt.stopRequestedAt !== null
}
