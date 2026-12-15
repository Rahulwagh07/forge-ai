import 'server-only'
import { createHash, randomBytes } from 'node:crypto'
import { installationOctokit } from '@repo/github'
import { z } from 'zod'
import { env } from '@/env'

export const GITHUB_LINK_LIFETIME_MS = 10 * 60_000
export const githubLinkStateSchema = z.string().regex(/^[a-f0-9]{64}$/)

export function newGithubLinkState() {
  return randomBytes(32).toString('hex')
}

export function githubLinkDigest(state: string) {
  return createHash('sha256').update(state).digest('hex')
}

export function githubCallbackUrl() {
  return new URL('/api/github/callback', env.NEXTAUTH_URL)
}

export async function verifyGithubInstallation(code: string, installationId: number) {
  if (!env.GITHUB_APP_CLIENT_ID || !env.GITHUB_APP_CLIENT_SECRET) return null
  const exchange = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json' },
    body: new URLSearchParams({
      client_id: env.GITHUB_APP_CLIENT_ID,
      client_secret: env.GITHUB_APP_CLIENT_SECRET,
      code,
      redirect_uri: githubCallbackUrl().href,
    }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!exchange.ok) return null
  const token = z.object({ access_token: z.string().min(1) }).safeParse(await exchange.json())
  if (!token.success) return null
  const octokit = installationOctokit(token.data.access_token)
  const installations = await octokit.paginate(
    octokit.rest.apps.listInstallationsForAuthenticatedUser,
  )
  const installation = installations.find((candidate) => candidate.id === installationId)
  const account = installation?.account
  if (!installation || installation.suspended_at || !account || !('login' in account)) return null
  if (installation.target_type === 'Organization') {
    const { data } = await octokit.rest.orgs.getMembershipForAuthenticatedUser({
      org: account.login,
    })
    if (data.state !== 'active' || data.role !== 'admin') return null
  } else {
    const { data } = await octokit.rest.users.getAuthenticated()
    if (installation.target_type !== 'User' || account.id !== data.id) return null
  }
  return { accountLogin: account.login, accountType: installation.target_type }
}
