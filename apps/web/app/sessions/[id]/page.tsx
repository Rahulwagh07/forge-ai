import { getSession } from '@/auth'
import { notFound, redirect } from 'next/navigation'
import { prisma } from '@repo/db'
import { WorkspaceLayout } from '@/components/workspace/shell/workspace-layout'
import { ownedSessionScope } from '@/lib/auth-guards'
import { parsePullRequestUrl, type PrState } from '@/lib/pull-request'
import { getPullRequestState } from '@/lib/pr-state'
import { diffFileMetaFromRow } from '@/lib/diff'
import type { StoredStep } from '@/lib/types'

export default async function SessionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const session = await getSession()
  if (!session?.user) redirect('/')
  const userId = session.userId
  if (!userId) redirect('/')

  const scope = ownedSessionScope(userId)
  const dbSession = await prisma.$transaction(
    (tx) =>
      tx.session.findFirst({
        where: { id, ...scope },
        include: {
          diffFiles: { orderBy: { path: 'asc' } },
          steps: {
            orderBy: [{ stepNumber: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
            take: 200,
          },
        },
      }),
    { isolationLevel: 'RepeatableRead' },
  )
  if (!dbSession) {
    notFound()
  }
  const steps: StoredStep[] = dbSession.steps
    .slice()
    .reverse()
    .map((step) => ({
      type: step.type,
      content: (step.content ?? {}) as StoredStep['content'],
      createdAt: step.createdAt.toISOString(),
    }))

  const initialDiffFiles = dbSession.diffFiles.map(diffFileMetaFromRow)

  let initialPrState: PrState | undefined
  if (dbSession.prUrl) {
    const ref = parsePullRequestUrl(dbSession.prUrl)
    if (ref) {
      const [owner, repo] = ref.repoFullName.split('/')
      if (owner && repo) {
        initialPrState = (await getPullRequestState({ owner, repo }, ref.number)) ?? undefined
      }
    }
  }

  return (
    <main className="flex h-full min-h-0 w-full flex-1 flex-col pl-3 md:pl-4 xl:pl-6">
      <WorkspaceLayout
        sessionId={id}
        initialSteps={steps}
        initialCursor={dbSession.eventSequence.toString()}
        initialStatus={dbSession.status}
        initialPrompt={dbSession.prompt}
        mode={dbSession.mode}
        initialBranchName={dbSession.branchName}
        initialPrUrl={dbSession.prUrl}
        initialPrState={initialPrState}
        initialDiffFiles={initialDiffFiles}
      />
    </main>
  )
}
