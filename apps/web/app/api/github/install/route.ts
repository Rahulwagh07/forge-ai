import { NextResponse } from 'next/server'
import { prisma } from '@repo/db'
import { env } from '@/env'
import { requireUser } from '@/lib/auth-guards'
import { GITHUB_LINK_LIFETIME_MS, githubLinkDigest, newGithubLinkState } from '@/lib/github-link'

export async function GET() {
  const user = await requireUser('github-link')
  if ('error' in user) return user.error
  if (!env.GITHUB_APP_CLIENT_ID || !env.GITHUB_APP_CLIENT_SECRET) {
    return NextResponse.json({ error: 'GitHub linking is unavailable' }, { status: 503 })
  }
  const state = newGithubLinkState()
  const now = new Date()
  await prisma.$transaction([
    prisma.githubLinkState.deleteMany({ where: { expiresAt: { lte: now } } }),
    prisma.githubLinkState.create({
      data: {
        digest: githubLinkDigest(state),
        userId: user.data.userId,
        expiresAt: new Date(now.getTime() + GITHUB_LINK_LIFETIME_MS),
      },
    }),
  ])
  const install = new URL(
    `https://github.com/apps/${encodeURIComponent(env.GITHUB_APP_SLUG)}/installations/new`,
  )
  install.searchParams.set('state', state)
  return NextResponse.redirect(install)
}
