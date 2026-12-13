import { queueFull, overloaded } from '@/lib/admission'
import { NextRequest, NextResponse } from 'next/server'
import { appendSessionEvent, prisma } from '@repo/db'
import { lockOwnedSession, requireUser } from '@/lib/auth-guards'
import { log } from '@/lib/log'
import { notifySessionQueue } from '@/lib/session-stream'
import { parseBody } from '@/lib/validation'
import { steerMessageSchema } from '@/lib/schemas/session-messages'

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id: sessionId } = await params

  const user = await requireUser('session-write')
  if ('error' in user) return user.error

  try {
    const parsed = await parseBody(request, steerMessageSchema)
    if ('error' in parsed) return parsed.error
    const { message } = parsed.data

    let queued = false
    const response = await prisma.$transaction(async (tx) => {
      const session = await lockOwnedSession(tx, sessionId, user.data.userId)
      if (!session) return NextResponse.json({ error: 'Session not found' }, { status: 404 })
      if (session.publicationId)
        return NextResponse.json({ error: 'Publication in progress' }, { status: 409 })
      if (session.status === 'QUEUED') {
        return NextResponse.json({ error: 'Session is not running' }, { status: 400 })
      }

      if (session.status !== 'RUNNING' && (await queueFull(tx, user.data.userId)))
        return overloaded()

      const lastStep = await tx.sessionStep.findFirst({
        where: { sessionId },
        orderBy: [{ stepNumber: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        select: { stepNumber: true },
      })
      await tx.sessionStep.create({
        data: {
          sessionId,
          stepNumber: (lastStep?.stepNumber ?? 0) + 1,
          type: 'STEERING',
          content: { message },
        },
      })
      await appendSessionEvent(tx, sessionId, null, 'steering_received', {})
      if (session.status !== 'RUNNING') {
        await tx.session.update({
          where: { id: sessionId },
          data: { status: 'QUEUED', completedAt: null, lastActiveAt: new Date() },
        })
        queued = true
      }
      return NextResponse.json({ success: true })
    })
    if (queued) notifySessionQueue()
    return response
  } catch (error) {
    log.error('failed to send steering message', {
      error: error instanceof Error ? error.message : String(error),
    })
    return NextResponse.json({ error: 'Failed to send steering message' }, { status: 500 })
  }
}
