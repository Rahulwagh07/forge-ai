import 'server-only'
import { prisma } from '@repo/db'
import type { SessionStatus } from '@repo/db'
import { queueFull } from './admission'
import { lockOwnedSession } from './auth-guards'
import { notifySessionQueue } from './session-stream'

export async function requeueSession(
  sessionId: string,
  userId: string,
  fromStatuses: SessionStatus[],
  nextStatus: SessionStatus,
) {
  const result = await prisma.$transaction(async (tx) => {
    const session = await lockOwnedSession(tx, sessionId, userId)
    if (!session || session.publicationId || !fromStatuses.includes(session.status))
      return { status: session?.status ?? '', queued: false }
    if (await queueFull(tx, userId)) return null
    await tx.session.update({
      where: { id: sessionId },
      data: { status: nextStatus, completedAt: null, lastActiveAt: new Date() },
    })
    return { status: nextStatus, queued: true }
  })
  if (result?.queued) notifySessionQueue()
  return result
}
