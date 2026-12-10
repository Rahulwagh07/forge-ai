import { NextRequest, NextResponse } from 'next/server'
import { prisma, type Prisma } from '@repo/db'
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
      if (session.status === 'RUNNING') {
        await requestStop(tx, sessionId)
      } else if (session.status === 'QUEUED') {
        await tx.session.update({
          where: { id: sessionId },
          data: { status: 'AWAITING_INPUT', completedAt: null, lastActiveAt: new Date() },
        })
      }
      return NextResponse.json({ success: true })
    })
  } catch (error) {
    log.error('failed to stop session', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    })
    return NextResponse.json({ error: 'Failed to stop session' }, { status: 500 })
  }
}

async function requestStop(tx: Prisma.TransactionClient, sessionId: string): Promise<void> {
  const lastStep = await tx.sessionStep.findFirst({
    where: { sessionId },
    orderBy: [{ stepNumber: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
    select: { stepNumber: true },
  })
  await tx.sessionStep.create({
    data: {
      sessionId,
      stepNumber: (lastStep?.stepNumber ?? 0) + 1,
      type: 'STOP',
      content: {},
    },
  })
}
