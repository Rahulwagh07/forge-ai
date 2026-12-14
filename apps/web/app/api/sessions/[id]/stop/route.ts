import { NextRequest, NextResponse } from 'next/server'
import { appendSessionEvent, prisma } from '@repo/db'
import { lockOwnedSession, requireUser } from '@/lib/auth-guards'
import { log } from '@/lib/log'
import { parseParams } from '@/lib/validation'
import { idParamSchema } from '@/lib/schemas/common'

export async function POST(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id: sessionId } = await params

  const parsedParams = parseParams({ id: sessionId }, idParamSchema)
  if ('error' in parsedParams) return parsedParams.error

  const user = await requireUser('session-write')
  if ('error' in user) return user.error

  try {
    return await prisma.$transaction(async (tx) => {
      const session = await lockOwnedSession(tx, sessionId, user.data.userId)
      if (!session) return NextResponse.json({ error: 'Session not found' }, { status: 404 })
      const [attempt] = await tx.sessionAttempt.updateManyAndReturn({
        where: {
          sessionId,
          status: { in: ['RESERVED', 'BOOTING', 'EXECUTING'] },
          stopRequestedAt: null,
        },
        data: { stopRequestedAt: new Date() },
        select: { generation: true },
      })
      if (attempt) {
        await appendSessionEvent(tx, sessionId, attempt.generation, 'stop_requested', {})
      }
      if (session.status === 'QUEUED') {
        await tx.session.update({
          where: { id: sessionId },
          data: { status: 'AWAITING_INPUT', completedAt: null, lastActiveAt: new Date() },
        })
        await appendSessionEvent(tx, sessionId, null, 'queue_cancelled', {})
      }
      return NextResponse.json({
        success: true,
        status: session.status === 'QUEUED' ? 'AWAITING_INPUT' : session.status,
      })
    })
  } catch (error) {
    log.error('failed to stop session', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    })
    return NextResponse.json({ error: 'Failed to stop session' }, { status: 500 })
  }
}
