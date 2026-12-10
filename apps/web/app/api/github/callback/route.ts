import { NextRequest, NextResponse } from 'next/server'
import { prisma, Prisma } from '@repo/db'
import { z } from 'zod'
import { env } from '@/env'
import { requireUser } from '@/lib/auth-guards'
import {
  githubCallbackUrl,
  githubLinkDigest,
  githubLinkStateSchema,
  verifyGithubInstallation,
} from '@/lib/github-link'
import { syncUserGithubInstallations } from '@/lib/github-sync'
import { parseQuery } from '@/lib/validation'

const callbackSchema = z.object({
  state: githubLinkStateSchema,
  installation_id: z
    .string()
    .regex(/^[1-9]\d{0,14}$/)
    .optional(),
  code: z.string().min(1).max(256).optional(),
})

export async function GET(request: NextRequest) {
  const user = await requireUser('github-link')
  if ('error' in user) return user.error
  const parsed = parseQuery(request.nextUrl, callbackSchema)
  if ('error' in parsed) return parsed.error
  const { state, installation_id: installationId, code } = parsed.data
  const userId = user.data.userId
  const where = { digest: githubLinkDigest(state), userId, expiresAt: { gt: new Date() } }

  if (!code && installationId && env.GITHUB_APP_CLIENT_ID) {
    const bound = await prisma.githubLinkState.updateMany({
      where: { ...where, installationId: null },
      data: { installationId },
    })
    if (bound.count !== 1) return invalidLink()
    const authorize = new URL('https://github.com/login/oauth/authorize')
    authorize.searchParams.set('client_id', env.GITHUB_APP_CLIENT_ID)
    authorize.searchParams.set('redirect_uri', githubCallbackUrl().href)
    authorize.searchParams.set('state', state)
    return NextResponse.redirect(authorize)
  }

  if (!code) return invalidLink()
  const [attempt] = await prisma.$queryRaw<{ installationId: string }[]>`
    DELETE FROM "GithubLinkState"
    WHERE "digest" = ${where.digest} AND "userId" = ${userId}
      AND "expiresAt" > timezone('UTC', clock_timestamp())
      AND "installationId" IS NOT NULL
      AND (${installationId ?? null}::text IS NULL OR "installationId" = ${installationId ?? null})
    RETURNING "installationId"
  `
  if (!attempt?.installationId) return invalidLink()

  try {
    const verified = await verifyGithubInstallation(code, Number(attempt.installationId))
    if (!verified) return invalidLink()
    await prisma.githubInstallation.upsert({
      where: { installationId: attempt.installationId, userId },
      update: { ...verified, revokedAt: null, revision: { increment: 1 } },
      create: { installationId: attempt.installationId, userId, ...verified },
    })
    await syncUserGithubInstallations(userId)
    return NextResponse.redirect(new URL('/', env.NEXTAUTH_URL))
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return invalidLink()
    }
    return NextResponse.json({ error: 'GitHub verification failed' }, { status: 502 })
  }
}

function invalidLink() {
  return NextResponse.json({ error: 'Invalid or unauthorized GitHub link' }, { status: 403 })
}
