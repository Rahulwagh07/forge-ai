import { modelCatalog } from '@repo/db/model-catalog'
import { queueFull, overloaded } from '@/lib/admission'
import { createHash } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { appendSessionEvent, Prisma, prisma } from '@repo/db'
import { ownedRepoScope, ownedSessionScope, requireUser } from '@/lib/auth-guards'
import { log } from '@/lib/log'
import { notifySessionQueue } from '@/lib/session-stream'
import { parseBody, parseQuery } from '@/lib/validation'
import { createSessionSchema, sessionListQuerySchema } from '@/lib/schemas/sessions'

export async function GET(request: NextRequest) {
  const user = await requireUser()
  if ('error' in user) return user.error
  const userId = user.data.userId

  const parsed = parseQuery(request.nextUrl, sessionListQuerySchema)
  if ('error' in parsed) return parsed.error
  const q = parsed.data.q

  // list the user's sessions, matching query against prompt or repo name when set
  const sessions = await prisma.session.findMany({
    where: {
      ...ownedSessionScope(userId),
      ...(q
        ? {
            OR: [
              { prompt: { contains: q, mode: 'insensitive' } },
              { repo: { fullName: { contains: q, mode: 'insensitive' } } },
            ],
          }
        : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: q ? 50 : 30,
    select: {
      id: true,
      prompt: true,
      createdAt: true,
      status: true,
      pinnedAt: true,
      repo: { select: { fullName: true } },
    },
  })

  return NextResponse.json({
    sessions: sessions.map(({ repo, ...s }) => ({
      ...s,
      createdAt: s.createdAt.toISOString(),
      pinned: s.pinnedAt !== null,
      pinnedAt: s.pinnedAt?.toISOString() ?? null,
      repoFullName: repo.fullName,
    })),
  })
}

export async function POST(request: NextRequest) {
  const enqueueKey = request.headers.get('idempotency-key')

  try {
    const user = await requireUser('session-write')
    if ('error' in user) return user.error
    const userId = user.data.userId
    if (enqueueKey !== null && !/^[a-zA-Z0-9_-]{1,128}$/.test(enqueueKey)) {
      return NextResponse.json({ error: 'Invalid idempotency key' }, { status: 400 })
    }
    const parsed = await parseBody(request, createSessionSchema)
    if ('error' in parsed) return parsed.error
    const { repoId, prompt, provider, mode, baseBranch } = parsed.data
    const models = modelCatalog()
    const modelRoute = parsed.data.modelRoute ?? models[0]!.route
    const enqueueDigest = enqueueKey
      ? createHash('sha256')
          .update(
            JSON.stringify([
              repoId,
              prompt,
              provider,
              mode,
              baseBranch ?? null,
              ...(parsed.data.modelRoute ? [modelRoute] : []),
            ]),
          )
          .digest('hex')
      : null

    // Replay a saved request before applying current catalog rules: a retry
    // must still resolve its session after the model leaves FORGE_MODELS.
    if (enqueueDigest) {
      const prior = await prisma.session.findFirst({
        where: { ...ownedSessionScope(userId), enqueueKey },
        select: { id: true, status: true, enqueueDigest: true },
      })
      if (prior) {
        return prior.enqueueDigest === enqueueDigest
          ? NextResponse.json({ sessionId: prior.id, status: prior.status })
          : NextResponse.json({ error: 'Idempotency key is already in use' }, { status: 409 })
      }
    }

    if (!models.some((option) => option.route === modelRoute)) {
      return NextResponse.json(
        { error: 'Model unavailable. Refresh the page and choose another model.' },
        { status: 400 },
      )
    }

    const repo = await prisma.repo.findFirst({
      where: { id: repoId, ...ownedRepoScope(userId) },
      select: { id: true },
    })

    if (!repo) {
      return NextResponse.json({ error: 'Repository not found' }, { status: 404 })
    }

    try {
      const dbSession = await prisma.$transaction(
        async (tx) => {
          if (await queueFull(tx, userId)) {
            if (!enqueueKey) return overloaded()
            const prior = await tx.session.findFirst({
              where: { ...ownedSessionScope(userId), enqueueKey },
              select: { id: true, status: true, enqueueDigest: true },
            })
            if (!prior) return overloaded()
            return prior.enqueueDigest === enqueueDigest
              ? NextResponse.json({ sessionId: prior.id, status: prior.status })
              : NextResponse.json({ error: 'Idempotency key is already in use' }, { status: 409 })
          }
          const session = await tx.session.create({
            data: {
              prompt,
              modelRoute,
              provider,
              mode,
              userId,
              repoId: repo.id,
              baseBranch: baseBranch ?? null,
              enqueueKey,
              enqueueDigest,
            },
            select: { id: true, status: true },
          })
          await appendSessionEvent(tx, session.id, null, 'queued', {})
          return session
        },
        { maxWait: 15_000 },
      )
      if (dbSession instanceof NextResponse) return dbSession
      notifySessionQueue()
      log.info('session queued')
      return NextResponse.json(
        { sessionId: dbSession.id, status: dbSession.status },
        { status: 201 },
      )
    } catch (error) {
      if (
        !enqueueKey ||
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        error.code !== 'P2002'
      ) {
        throw error
      }

      const session = await prisma.session.findFirst({
        where: { ...ownedSessionScope(userId), enqueueKey },
        select: { id: true, status: true, enqueueDigest: true },
      })
      if (!session || session.enqueueDigest !== enqueueDigest) {
        return NextResponse.json({ error: 'Idempotency key is already in use' }, { status: 409 })
      }
      return NextResponse.json({ sessionId: session.id, status: session.status })
    }
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      (error.code === 'P2024' || error.code === 'P2028')
    ) {
      log.warn('session create transaction unavailable', { code: error.code })
      return NextResponse.json(
        { error: 'Session admission temporarily unavailable. Retry shortly.' },
        { status: 503, headers: { 'Retry-After': '2' } },
      )
    }
    log.error('failed to create session', {
      error: error instanceof Error ? error.message : String(error),
    })
    return NextResponse.json({ error: 'Failed to create session' }, { status: 500 })
  }
}
