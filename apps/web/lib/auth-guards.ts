import 'server-only'
import { NextResponse } from 'next/server'
import { prisma } from '@repo/db'
import type { Prisma, SessionStatus } from '@repo/db'
import { getSession } from '@/auth'

type GuardResult<T> = { data: T } | { error: NextResponse }

export async function requireUser(): Promise<GuardResult<{ userId: string }>> {
  const authSession = await getSession()
  if (!authSession?.user || !authSession.userId) {
    return {
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    }
  }
  return { data: { userId: authSession.userId } }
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
  return { userId, repo: { installation: { userId } } }
}

export async function lockOwnedSession(
  tx: Prisma.TransactionClient,
  sessionId: string,
  userId: string,
) {
  const [session] = await tx.$queryRaw<{ status: SessionStatus }[]>`
    SELECT s."status" FROM "Session" s
    JOIN "Repo" r ON r."id" = s."repoId"
    JOIN "GithubInstallation" i ON i."id" = r."installationId"
    WHERE s."id" = ${sessionId} AND s."userId" = ${userId} AND i."userId" = ${userId}
    FOR UPDATE OF s
  `
  return session
}
