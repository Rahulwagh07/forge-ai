import 'server-only'
import type { Prisma } from '@repo/db'
import { NextResponse } from 'next/server'

const MAX_PENDING_PER_OWNER = 16

export async function queueFull(tx: Prisma.TransactionClient, userId: string) {
  // A separate statement after the lock sees the latest committed submissions.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${userId}::text,1))`
  const [row] = await tx.$queryRaw<{ full: boolean }[]>`
 SELECT EXISTS(
   SELECT FROM "Session" s
   JOIN "Repo" r ON r."id" = s."repoId"
   JOIN "GithubInstallation" i ON i."id" = r."installationId"
   WHERE s."userId"=${userId} AND s."status"='QUEUED' AND s."publicationId" IS NULL
     AND i."userId"=s."userId" AND i."revokedAt" IS NULL AND r."removedAt" IS NULL
   OFFSET ${MAX_PENDING_PER_OWNER - 1} LIMIT 1) AS full`
  return row?.full !== false
}

export function overloaded() {
  return NextResponse.json(
    { error: 'Session queue full. Wait for a session to start or cancel a queued session.' },
    { status: 429, headers: { 'Retry-After': '10' } },
  )
}
