import { createHash } from 'node:crypto'
import type { Prisma } from './generated/prisma/client'

const docsPath = /^(?:README\.md|docs\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:txt|md))$/
const unsafeText = /(?![\n\t])[\p{Cc}\p{Cf}\u2028\u2029]/u

export async function publicationReview(
  tx: Prisma.TransactionClient,
  sessionId: string,
  userId: string,
) {
  const session = await tx.session.findFirst({
    where: {
      id: sessionId,
      userId,
      mode: 'AGENT',
      status: { in: ['PAUSED', 'AWAITING_INPUT', 'DONE'] },
      attempts: { none: { status: { not: 'ENDED' } } },
      repo: { removedAt: null, installation: { userId, revokedAt: null } },
    },
    select: {
      generation: true,
      repoId: true,
      sandboxBaseCommit: true,
      baseBranch: true,
      publicationId: true,
      repo: {
        select: {
          githubRepoId: true,
          installationId: true,
          fullName: true,
          defaultBranch: true,
          installation: { select: { revision: true } },
        },
      },
    },
  })
  if (!session?.sandboxBaseCommit) return null
  const { repo } = session
  const base = session.baseBranch ?? repo.defaultBranch
  if (process.env.FORGE_PUBLICATION_TARGET !== [repo.githubRepoId, repo.fullName, base].join(':'))
    return null
  const checkpoint = await tx.workspaceCheckpoint.findFirst({
    where: { status: 'READY', attempt: { sessionId } },
    orderBy: { eventSequence: 'desc' },
  })
  if (
    !checkpoint?.sha256 ||
    checkpoint.baseCommit !== session.sandboxBaseCommit ||
    checkpoint.manifestVersion !== 1
  )
    return null
  const files = await tx.sessionDiffFile.findMany({
    where: { sessionId },
    orderBy: { path: 'asc' },
    take: 33,
    select: {
      path: true,
      patch: true,
      oldContent: true,
      newContent: true,
      status: true,
      binary: true,
      contentTooLarge: true,
    },
  })
  if (
    !files.length ||
    files.length > 32 ||
    files.some(
      (f) =>
        !docsPath.test(f.path) ||
        f.path.length > 180 ||
        f.binary ||
        f.contentTooLarge ||
        !f.patch ||
        f.newContent === null ||
        f.oldContent === null ||
        unsafeText.test(f.newContent) ||
        unsafeText.test(f.oldContent) ||
        !['created', 'modified'].includes(f.status),
    )
  )
    return null
  const binding = {
    sessionId,
    userId,
    repoId: session.repoId,
    githubRepoId: repo.githubRepoId,
    installationId: repo.installationId,
    installationRevision: repo.installation.revision,
    fullName: repo.fullName,
    base,
    baseCommit: checkpoint.baseCommit,
    destination: 'forge/review-' + checkpoint.id,
    generation: session.generation,
    checkpointId: checkpoint.id,
    digest: checkpoint.sha256,
  }
  const reviewDigest = createHash('sha256')
    .update(JSON.stringify({ ...binding, githubRepoId: String(repo.githubRepoId), files }))
    .digest('hex')
  return {
    binding: { ...binding, reviewDigest },
    files,
    checkpoint,
    publicationId: session.publicationId,
  }
}
