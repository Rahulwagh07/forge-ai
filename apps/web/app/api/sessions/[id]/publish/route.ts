import { randomUUID } from 'node:crypto'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma, publicationReview, appendSessionEvent } from '@repo/db'
import { lockOwnedSession, requireUser, requireOwnedSession } from '@/lib/auth-guards'
import { parseBody } from '@/lib/validation'

type Context = { params: Promise<{ id: string }> }
const approval = z.strictObject({ reviewDigest: z.string().regex(/^[a-f0-9]{64}$/) })
const TTL_MS = 10 * 60 * 1000
const unavailable = () =>
  NextResponse.json({ error: 'No eligible review for this checkpoint' }, { status: 409 })

export async function GET(_request: Request, { params }: Context) {
  const user = await requireUser('session-write')
  if ('error' in user) return user.error
  const { id } = await params
  const { userId } = user.data
  const owned = await requireOwnedSession(id, userId, { id: true })
  if ('error' in owned) return owned.error
  return prisma.$transaction(
    async (tx) => {
      const review = await publicationReview(tx, id, userId)
      if (!review) return unavailable()
      const {
        binding: { destination, base, baseCommit, fullName, reviewDigest, githubRepoId },
        files,
      } = review
      const intent = await tx.publication.findUnique({
        where: { githubRepoId_destination: { githubRepoId, destination } },
        select: { state: true, prNumber: true },
      })
      return NextResponse.json(
        {
          destination,
          base,
          baseCommit,
          fullName,
          reviewDigest,
          files: files.map(({ path, patch }) => ({ path, patch })),
          intent,
        },
        { headers: { 'Cache-Control': 'private, no-store' } },
      )
    },
    { isolationLevel: 'RepeatableRead' },
  )
}

export async function POST(request: Request, { params }: Context) {
  const user = await requireUser('session-write')
  if ('error' in user) return user.error
  if (
    request.headers.get('origin') !== new URL(request.url).origin ||
    request.headers.get('content-type')?.split(';')[0] !== 'application/json'
  )
    return NextResponse.json({ error: 'Invalid origin or content type' }, { status: 403 })
  const parsed = await parseBody(request, approval)
  if ('error' in parsed) return parsed.error
  const { id } = await params
  const { userId } = user.data
  return prisma.$transaction(async (tx) => {
    const session = await lockOwnedSession(tx, id, userId)
    if (!session) return NextResponse.json({ error: 'Session not found' }, { status: 404 })
    const review = await publicationReview(tx, id, userId)
    if (!review || review.binding.reviewDigest !== parsed.data.reviewDigest) {
      await appendSessionEvent(tx, id, null, 'publication_denied', {})
      return unavailable()
    }
    const { githubRepoId, destination } = review.binding
    const prior = await tx.publication.findUnique({
      where: { githubRepoId_destination: { githubRepoId, destination } },
    })
    if (prior)
      return prior.reviewDigest === parsed.data.reviewDigest
        ? NextResponse.json({ state: prior.state })
        : unavailable()
    if (session.publicationId) return unavailable()
    const publicationId = randomUUID()
    await tx.publication.create({
      data: { ...review.binding, id: publicationId, expiresAt: new Date(Date.now() + TTL_MS) },
    })
    await tx.session.update({ where: { id }, data: { publicationId } })
    await appendSessionEvent(tx, id, null, 'publication_approved', { publicationId })
    return NextResponse.json({ state: 'APPROVED', publicationId }, { status: 202 })
  })
}
