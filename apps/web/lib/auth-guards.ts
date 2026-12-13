import 'server-only'
import { NextResponse } from 'next/server'
import { prisma } from '@repo/db'
import type { Prisma, SessionStatus } from '@repo/db'
import { getSession } from '@/auth'

type GuardResult<T> = { data: T } | { error: NextResponse }

const REQUEST_LIMITS = { 'session-write': 60, 'github-link': 10, 'session-stream': 60 } as const
type RequestScope = keyof typeof REQUEST_LIMITS

export async function requireUser(scope?: RequestScope): Promise<GuardResult<{ userId: string }>> {
  const authSession = await getSession()
  if (!authSession?.user || !authSession.userId) {
    return {
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    }
  }
  const userId = authSession.userId
  if (scope) {
    const [allowed] = await prisma.$queryRaw<{ count: number }[]>`
      WITH bucket AS (SELECT floor(extract(epoch FROM statement_timestamp()) / 60)::bigint AS minute)
      INSERT INTO "WebRateLimit" ("userId", "scope", "windowStart", "count")
      SELECT ${userId}, ${scope}, minute, 1 FROM bucket
      ON CONFLICT ("userId", "scope") DO UPDATE
      SET "windowStart" = EXCLUDED."windowStart",
          "count" = CASE
            WHEN "WebRateLimit"."windowStart" < EXCLUDED."windowStart" THEN 1
            ELSE "WebRateLimit"."count" + 1
          END
      WHERE "WebRateLimit"."windowStart" < EXCLUDED."windowStart"
         OR ("WebRateLimit"."windowStart" = EXCLUDED."windowStart"
             AND "WebRateLimit"."count" < ${REQUEST_LIMITS[scope]})
      RETURNING "count"
    `
    if (!allowed) {
      return {
        error: NextResponse.json(
          { error: 'Too many requests' },
          {
            status: 429,
            headers: { 'Retry-After': '60' },
          },
        ),
      }
    }
  }
  return { data: { userId } }
}

export async function requireOwnedSession<T extends Prisma.SessionSelect>(
  sessionId: string,
  userId: string,
  select: T,
): Promise<GuardResult<Prisma.SessionGetPayload<{ select: T }>>> {
  const session = await prisma.session.findFirst({
    where: { id: sessionId, ...ownedSessionScope(userId) },
    select,
  })
  if (session) return { data: session }
  return { error: NextResponse.json({ error: 'Session not found' }, { status: 404 }) }
}

export function ownedSessionScope(userId: string): Prisma.SessionWhereInput {
  return { userId, repo: ownedRepoScope(userId) }
}

export function ownedRepoScope(userId: string): Prisma.RepoWhereInput {
  return { removedAt: null, installation: { userId, revokedAt: null } }
}

export async function lockOwnedSession(
  tx: Prisma.TransactionClient,
  sessionId: string,
  userId: string,
) {
  const [session] = await tx.$queryRaw<{ status: SessionStatus; publicationId: string | null }[]>`
    SELECT s."status",s."publicationId" FROM "Session" s
    JOIN "Repo" r ON r."id" = s."repoId"
    JOIN "GithubInstallation" i ON i."id" = r."installationId"
    WHERE s."id" = ${sessionId} AND s."userId" = ${userId} AND i."userId" = ${userId}
      AND r."removedAt" IS NULL AND i."revokedAt" IS NULL
    FOR UPDATE OF s
  `
  return session
}
