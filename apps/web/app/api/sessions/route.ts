import { modelCatalog } from '@repo/db/model-catalog'
import { overloaded } from '@/lib/admission'
import { createHash } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { Prisma, prisma } from '@repo/db'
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

    // The unique owner/key constraint handles concurrent submissions. Look up the
    // original response only on conflict or when admission rules would reject it.
    async function replayOr(fallback: NextResponse) {
      if (!enqueueKey) return fallback
      const prior = await prisma.session.findFirst({
        where: { ...ownedSessionScope(userId), enqueueKey },
        select: { id: true, status: true, enqueueDigest: true },
      })
      if (!prior) return fallback
      return prior.enqueueDigest === enqueueDigest
        ? NextResponse.json({ sessionId: prior.id, status: prior.status })
        : NextResponse.json({ error: 'Idempotency key is already in use' }, { status: 409 })
    }

    if (!models.some((option) => option.route === modelRoute)) {
      return await replayOr(
        NextResponse.json(
          { error: 'Model unavailable. Refresh the page and choose another model.' },
          { status: 400 },
        ),
      )
    }

    const [created] = await prisma.$queryRaw<{ sessionId: string }[]>`
      WITH queued AS (
        INSERT INTO "Session" (
          id, "userId", "repoId", prompt, provider, mode, "modelRoute",
          "baseBranch", "enqueueKey", "enqueueDigest", "eventSequence"
        )
        SELECT gen_random_uuid()::text, ${userId}, r.id, ${prompt},
               ${provider}::"ModelProvider", ${mode}::"SessionMode", ${modelRoute},
               ${baseBranch ?? null}, ${enqueueKey}, ${enqueueDigest}, 1
        FROM "Repo" r JOIN "GithubInstallation" i ON i.id = r."installationId"
        WHERE r.id = ${repoId} AND i."userId" = ${userId}
          AND r."removedAt" IS NULL AND i."revokedAt" IS NULL
          AND NOT forge_queue_full(${userId})
        ON CONFLICT ("userId", "enqueueKey") DO NOTHING
        RETURNING id
      )
      INSERT INTO "SessionEvent" ("sessionId", sequence, kind, payload)
      SELECT id, 1, 'queued', '{}'::jsonb FROM queued
      RETURNING "sessionId"
    `
    if (!created) {
      const repo = await prisma.repo.findFirst({
        where: { id: repoId, ...ownedRepoScope(userId) },
        select: { id: true },
      })
      return await replayOr(
        repo ? overloaded() : NextResponse.json({ error: 'Repository not found' }, { status: 404 }),
      )
    }
    notifySessionQueue()
    log.info('session queued')
    return NextResponse.json({ ...created, status: 'QUEUED' }, { status: 201 })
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
