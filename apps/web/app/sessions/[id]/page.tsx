import { getSession } from '@/auth'
import { notFound, redirect } from 'next/navigation'
import { legacyModel, parseModel } from '@repo/db/model-catalog'
import { prisma } from '@repo/db'
import { WorkspaceLayout } from '@/components/workspace/shell/workspace-layout'
import { ownedSessionScope } from '@/lib/auth-guards'
import { parsePullRequestUrl, type PrState } from '@/lib/pull-request'
import { getPullRequestState } from '@/lib/pr-state'
import { HISTORY_PAGE_SIZE, historyOrder, historyPage } from '@/lib/history'
import { diffMetaSelect, diffFileMetaFromRow } from '@/lib/diff'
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
          diffFiles: { select: diffMetaSelect, orderBy: { path: 'asc' } },
          steps: {
            orderBy: historyOrder,
            take: HISTORY_PAGE_SIZE + 1,
          },
        },
      }),
    { isolationLevel: 'RepeatableRead' },
  )
  if (!dbSession) {
    notFound()
  }
  const model = parseModel(dbSession.modelRoute ?? legacyModel)
  const { steps, before } = historyPage(dbSession.steps)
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
        key={id}
        sessionId={id}
        initialSteps={steps as StoredStep[]}
        initialBefore={before ?? null}
        initialCursor={dbSession.eventSequence.toString()}
        modelLabel={`${model.name} · ${model.model}`}
        initialFailure={dbSession.failureMessage}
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
