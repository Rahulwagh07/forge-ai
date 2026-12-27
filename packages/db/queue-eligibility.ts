import { Prisma } from './generated/prisma/client'

// Callers alias the candidate Session row as s.
const eligibleSession = Prisma.sql`
  s."status" = 'QUEUED'
  AND s."publicationId" IS NULL
  AND s."nextEligibleAt" <= timezone('UTC', now())
  AND s."lastActiveAt" >= timezone('UTC', now()) - interval '24 hours'
  AND EXISTS (
    SELECT FROM "Repo" r JOIN "GithubInstallation" i ON i."id" = r."installationId"
    WHERE r."id" = s."repoId" AND i."userId" = s."userId"
      AND r."removedAt" IS NULL AND i."revokedAt" IS NULL
  )
`

const ownerHasNoAttempt = Prisma.sql`
  NOT EXISTS (
    SELECT FROM "SessionAttempt" a
    JOIN "Session" active ON active."id" = a."sessionId"
    WHERE active."userId" = s."userId" AND a."status" <> 'ENDED'
  )
`

export const dispatchableSession = Prisma.sql`${eligibleSession} AND ${ownerHasNoAttempt}`

export async function lockNextOwner(tx: Prisma.TransactionClient) {
  const [owner] = await tx.$queryRaw<{ id: string }[]>`
    SELECT u."id"
    FROM "Session" s
    JOIN "User" u ON u."id" = s."userId"
    WHERE ${dispatchableSession}
    ORDER BY u."lastDispatchAt" NULLS FIRST, s."createdAt", s."id"
    LIMIT 1 FOR UPDATE OF u SKIP LOCKED
  `
  return owner
}

export async function lockNextSession(tx: Prisma.TransactionClient, ownerId?: string) {
  // A concurrent claim may have committed while we acquired the owner lock.
  // Recheck in a fresh statement. Local Docker claims only exclude the same session.
  const candidate =
    ownerId !== undefined
      ? Prisma.sql`${dispatchableSession} AND s."userId" = ${ownerId}`
      : Prisma.sql`${eligibleSession} AND NOT EXISTS (
        SELECT FROM "SessionAttempt" WHERE "sessionId" = s."id" AND "status" <> 'ENDED'
      )`
  const [session] = await tx.$queryRaw<{ id: string }[]>`
    SELECT s."id" FROM "Session" s
    WHERE ${candidate}
    ORDER BY s."createdAt", s."id"
    LIMIT 1 FOR UPDATE OF s SKIP LOCKED
  `
  return session
}
