import { NextResponse } from 'next/server'
import { prisma } from '@repo/db'
import { ownedSessionScope, requireUser } from '@/lib/auth-guards'
import { HISTORY_PAGE_SIZE, historyOrder, historyPage } from '@/lib/history'

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser('session-stream')
  if ('error' in user) return user.error
  const { id: sessionId } = await params
  const before = new URL(request.url).searchParams.get('before')
  if (!before || before.length > 64)
    return NextResponse.json({ error: 'Missing history cursor' }, { status: 400 })
  const scope = { sessionId, session: ownedSessionScope(user.data.userId) }
  const cursor = await prisma.sessionStep.findFirst({
    where: { ...scope, id: before },
    select: { id: true },
  })
  if (!cursor) return NextResponse.json({ error: 'History unavailable' }, { status: 404 })
  const rows = await prisma.sessionStep.findMany({
    where: scope,
    cursor,
    skip: 1,
    orderBy: historyOrder,
    take: HISTORY_PAGE_SIZE + 1,
  })
  return NextResponse.json(historyPage(rows), { headers: { 'Cache-Control': 'private, no-store' } })
}
