import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@repo/db'
import { ownedSessionScope, requireOwnedSession, requireUser } from '@/lib/auth-guards'
import { diffMetaSelect, diffFileMetaFromRow, sumDiffTotals } from '@/lib/diff'
import { parseQuery } from '@/lib/validation'
import { diffQuerySchema } from '@/lib/schemas/session-diff'

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id: sessionId } = await params

  const user = await requireUser()
  if ('error' in user) return user.error
  const owned = await requireOwnedSession(sessionId, user.data.userId, { id: true })
  if ('error' in owned) return owned.error

  const parsed = parseQuery(request.url, diffQuerySchema)
  if ('error' in parsed) return parsed.error
  const { path, contents } = parsed.data
  const withContents = contents === '1'
  const scope = { sessionId, session: ownedSessionScope(user.data.userId) }
  if (path) {
    const row = await prisma.sessionDiffFile.findFirst({
      where: { ...scope, path },
      select: {
        ...diffMetaSelect,
        oldContent: withContents,
        newContent: withContents,
        patch: !withContents,
      },
    })
    if (!row) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    if (withContents) {
      return NextResponse.json({
        ...diffFileMetaFromRow(row),
        oldContent: row.oldContent ?? '',
        newContent: row.newContent ?? '',
      })
    }
    return NextResponse.json({ ...diffFileMetaFromRow(row), patch: row.patch })
  }

  const rows = await prisma.sessionDiffFile.findMany({
    where: scope,
    select: diffMetaSelect,
    orderBy: { path: 'asc' },
  })
  const files = rows.map(diffFileMetaFromRow)
  return NextResponse.json({ files, totals: sumDiffTotals(files) })
}
