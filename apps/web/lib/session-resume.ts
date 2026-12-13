import 'server-only'
import { prisma } from '@repo/db'
import type { SessionStatus } from '@repo/db'
import { ownedSessionScope } from './auth-guards'
import { notifySessionQueue } from './session-stream'

export async function requeueSession(
  sessionId: string,
  userId: string,
  fromStatuses: SessionStatus[],
  nextStatus: SessionStatus,
): Promise<{ status: string; queued: boolean }> {
  const updated = await prisma.session.updateMany({
    where: {
      id: sessionId,
      publicationId: null,
      ...ownedSessionScope(userId),
      status: { in: fromStatuses },
    },
    data: { status: nextStatus, completedAt: null, lastActiveAt: new Date() },
  })
  if (updated.count === 0) {
    const current = await prisma.session.findFirst({
      where: { id: sessionId, ...ownedSessionScope(userId) },
      select: { status: true },
    })
    return { status: current?.status ?? '', queued: false }
  }
  if (nextStatus === 'QUEUED') notifySessionQueue()
  return { status: nextStatus, queued: true }
}
