import { Prisma } from './generated/prisma/client'

// Callers alias the candidate Session row as s.
export const eligibleSession = Prisma.sql`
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

export function ownerHasNoAttempt(ownerId: Prisma.Sql) {
  return Prisma.sql`NOT EXISTS (
    SELECT FROM "SessionAttempt" a JOIN "Session" active ON active."id" = a."sessionId"
    WHERE active."userId" = ${ownerId} AND a."status" <> 'ENDED'
  )`
}
