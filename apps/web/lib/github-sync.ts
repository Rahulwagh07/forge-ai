import 'server-only'
import { prisma } from '@repo/db'
import { appOctokit, loadAppConfigFromEnv } from '@repo/github'
import { log } from './log'

export async function syncUserGithubInstallations(userId: string) {
  const config = loadAppConfigFromEnv()
  const linkedInstallations = await prisma.githubInstallation.findMany({
    where: { userId, revokedAt: null },
    select: { id: true, installationId: true, revision: true },
  })

  for (const installation of linkedInstallations) {
    try {
      const octokit = appOctokit(config, Number(installation.installationId))
      const repos = await octokit.paginate(octokit.rest.apps.listReposAccessibleToInstallation)
      await prisma.$transaction(async (tx) => {
        const synchronized = await tx.githubInstallation.updateMany({
          where: { id: installation.id, userId, revision: installation.revision, revokedAt: null },
          data: { revision: { increment: 1 } },
        })
        if (!synchronized.count) return

        for (const repo of repos) {
          const githubRepoId = BigInt(repo.id)
          const data = {
            fullName: repo.full_name,
            defaultBranch: repo.default_branch,
            removedAt: null,
          }
          await tx.repo.upsert({
            where: {
              installationId_githubRepoId: { installationId: installation.id, githubRepoId },
            },
            update: data,
            create: { ...data, installationId: installation.id, githubRepoId },
          })
        }
        await tx.repo.updateMany({
          where: {
            installationId: installation.id,
            removedAt: null,
            githubRepoId: { notIn: repos.map((repo) => BigInt(repo.id)) },
          },
          data: { removedAt: new Date() },
        })
      })
    } catch {
      log.error('github installation sync failed', { installationId: installation.installationId })
    }
  }

  return linkedInstallations[0] ?? null
}
