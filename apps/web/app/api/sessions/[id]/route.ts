import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@repo/db'
import { lockOwnedSession, requireUser } from '@/lib/auth-guards'
import { log } from '@/lib/log'
import { parseParams } from '@/lib/validation'
import { idParamSchema } from '@/lib/schemas/common'

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: sessionId } = await params

  const parsedParams = parseParams({ id: sessionId }, idParamSchema)
  if ('error' in parsedParams) return parsedParams.error

  const user = await requireUser('session-write')
  if ('error' in user) return user.error

  try {
    return await prisma.$transaction(async (tx) => {
      const session = await lockOwnedSession(tx, sessionId, user.data.userId)
      if (!session) return NextResponse.json({ error: 'Session not found' }, { status: 404 })

      const attempts = await tx.sessionAttempt.findMany({
        where: { sessionId },
        select: { status: true, _count: { select: { checkpoints: true } } },
      })
      if (
        session.status === 'RUNNING' ||
        attempts.some((attempt) => attempt.status !== 'ENDED' || attempt._count.checkpoints > 0)
      ) {
        return NextResponse.json(
          { error: 'Session cleanup is required before deletion' },
          { status: 409 },
        )
      }

      await tx.sessionAttempt.deleteMany({ where: { sessionId } })
      await tx.sessionStep.deleteMany({ where: { sessionId } })
      await tx.session.delete({ where: { id: sessionId } })
      return NextResponse.json({ success: true })
    })
  } catch (error) {
    log.error('failed to delete session', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    })
    return NextResponse.json({ error: 'Failed to delete session' }, { status: 500 })
  }
}
