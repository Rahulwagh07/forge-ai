import { ProviderError } from '@repo/agent-core'
import { prisma } from '@repo/db'
import type { Prisma } from '@repo/db'
import {
  loadAppConfigFromEnv,
  mintRepositoryInstallationToken,
  tokenEmbedUrl,
  parseRepoRef,
  type RepoRef,
} from '@repo/github'
import { RunnerCapacityError, type FirecrackerSandbox, type SandboxHandle } from '@repo/sandbox'
import {
  acquireSandbox,
  destroySandbox,
  getLocalSandboxHostId,
  touchSandbox,
} from '../sandbox/manager.ts'
import type { ManagedSandbox } from '../sandbox/manager.ts'
import { runAgentLoopForSession } from './loop/run.ts'
import { setSessionToken, clearSessionToken, redactFor } from '../runtime/redaction.ts'
import { commitProgress, publishEvent } from '../runtime/events.ts'
import { WorkspaceCheckpointError, WorkspaceCheckpoints } from '../sandbox/checkpoint.ts'
import type { CheckpointStore } from '../sandbox/checkpoint-store.ts'
import type { FirecrackerStartupTiming } from '../runtime/startup-timing.ts'
import { requireAttempt, assertActiveAttempt, requireAttemptCleanup } from '../runtime/attempt.ts'
import { log } from '../runtime/log.ts'
import { getChangeStats, ensureBaseBranch } from '../sandbox/git/index.ts'
import {
  finalizeIfNoSteering,
  pushAndNotify,
  requeueForSteering,
  finishWithPr,
} from './finalize.ts'
import { finalizeStopped } from './stop.ts'

type SessionWithRepo = Prisma.SessionGetPayload<{
  include: { repo: { include: { installation: true } } }
}>

interface SessionResources {
  repoRef: RepoRef
  token: string
  cloneUrl: string
  sandbox: SandboxHandle
  managedSandbox: ManagedSandbox
  branchName: string
  baseBranch: string
  askMode: boolean
  checkpoints?: WorkspaceCheckpoints
}

type FirecrackerRun = {
  sandbox: FirecrackerSandbox
  release: number[]
  expiresAtMs: number
  checkpointStore?: CheckpointStore
  timing?: FirecrackerStartupTiming
}

export async function runSession(
  sessionId: string,
  controller: AbortController,
  firecracker?: FirecrackerRun,
): Promise<void> {
  let sandbox: SandboxHandle | undefined

  log.info('starting session', { sessionId })

  const session = await loadSession(sessionId)
  if (!session) throw new Error(`Session ${sessionId} not found`)
  if (session.generation === 1)
    firecracker?.timing?.mark('sessionCreated', session.createdAt.getTime())
  firecracker?.timing?.mark('sessionLoaded')

  const askMode = session.mode === 'ASK'
  const resumeMode = !askMode && session.branchPushed

  if (firecracker) {
    const { attemptId } = requireAttempt(sessionId)
    await commitProgress(sessionId, { type: 'sandbox_preparing' }, (tx) =>
      tx.sessionAttempt.update({
        where: { id: attemptId, status: 'RESERVED' },
        data: { status: 'BOOTING' },
      }),
    )
  } else await publishEvent(sessionId, { type: 'status', status: 'RUNNING' })
  firecracker?.timing?.mark('runningCommitted')

  try {
    if (firecracker && !askMode && !firecracker.checkpointStore)
      throw new Error('Firecracker Agent mode requires checkpoint storage')
    const localDockerHostId = firecracker ? undefined : await getLocalSandboxHostId()
    const resources = await prepareSession(
      session,
      sessionId,
      askMode,
      resumeMode,
      controller.signal,
      firecracker,
      localDockerHostId,
    )
    if (!resources) return
    sandbox = resources.sandbox

    if (controller.signal.aborted) {
      if (resources.checkpoints) {
        await settleFirecrackerWorkspace(sessionId, resources.checkpoints, true)
        return
      }
      await finalizeStopped({
        sessionId,
        askMode: resources.askMode,
        sandbox: resources.sandbox,
        managedSandbox: resources.managedSandbox,
        branchName: resources.branchName,
        authUrl: resources.cloneUrl,
      })
      return
    }

    log.info('running agent loop', { sessionId })
    const { result: loopResult, commitRequested } = await runAgentLoopForSession({
      sessionId,
      modelRoute: session.modelRoute,
      prompt: session.prompt,
      askMode,
      baseBranch: resources.baseBranch,
      sandbox: resources.sandbox,
      authUrl: resources.cloneUrl,
      signal: controller.signal,
      checkpoints: resources.checkpoints,
      timing: firecracker?.timing,
    })

    log.info('agent loop completed', { sessionId, stoppedBy: loopResult.stoppedBy })
    await completeSessionRun(sessionId, session, resources, loopResult, commitRequested)
  } catch (error) {
    if (firecracker && !sandbox && controller.signal.aborted) {
      await finalizeStopped({ sessionId, askMode: true, branchName: '', authUrl: '' })
      return
    }
    if (firecracker && !sandbox && error instanceof RunnerCapacityError) throw error
    await failSession(sessionId, sandbox, error)
  } finally {
    clearSessionToken(sessionId)
  }
}

async function prepareSession(
  session: SessionWithRepo,
  sessionId: string,
  askMode: boolean,
  resumeMode: boolean,
  signal: AbortSignal,
  firecracker?: FirecrackerRun,
  localDockerHostId?: string,
): Promise<SessionResources | null> {
  const installation = session.repo.installation
  if (installation.userId !== session.userId || installation.revokedAt || session.repo.removedAt) {
    throw new Error('Session no longer owns its repository installation')
  }
  await assertActiveAttempt(sessionId)
  const repoRef = parseRepoRef(session.repo.fullName)
  firecracker?.timing?.mark('githubAuthStarted')
  const token = await mintRepositoryInstallationToken(loadAppConfigFromEnv(), {
    installationId: installation.installationId,
    repositoryId: session.repo.githubRepoId,
    readOnly: askMode || Boolean(firecracker),
  })
  firecracker?.timing?.mark('githubAuthFinished')
  setSessionToken(sessionId, token)
  const cloneUrl = tokenEmbedUrl(token, repoRef)
  const branchName = session.branchName ?? `agent/session-${sessionId}`
  const baseBranch = session.baseBranch ?? session.repo.defaultBranch
  let pinnedCommit: string | undefined
  let checkpoints: WorkspaceCheckpoints | undefined
  let acquired: Awaited<ReturnType<typeof acquireSandbox>>
  if (firecracker) {
    await assertActiveAttempt(sessionId)
    const { sandbox, release, expiresAtMs } = firecracker
    pinnedCommit = await sandbox.prepare(
      cloneUrl,
      baseBranch,
      session.sandboxBaseCommit,
      release,
      expiresAtMs,
      signal,
      firecracker.timing?.prepare,
    )
    if (!askMode && firecracker.checkpointStore) {
      sandbox.enableWorkspaceWrites()
      checkpoints = new WorkspaceCheckpoints(
        firecracker.checkpointStore,
        sandbox,
        sessionId,
        {
          userId: session.userId,
          repoId: session.repoId,
          installationId: installation.id,
        },
        pinnedCommit,
      )
      signal.throwIfAborted()
      if (await checkpoints.restore(signal)) {
        await publishEvent(sessionId, { type: 'workspace_restored', sandboxId: sandbox.id })
      }
    }
    acquired = { sandbox, managed: { sandbox, lastUsedAt: Date.now() } }
  } else {
    acquired = await acquireSandbox({
      attemptId: requireAttempt(sessionId).attemptId,
      sessionId,
      askMode,
      resumeMode,
      repoCloneUrl: cloneUrl,
      branchName,
      baseBranch,
      gitToken: token,
    })
  }

  try {
    if (!firecracker && !askMode && !resumeMode) {
      const baseState = await ensureBaseBranch(acquired.sandbox, baseBranch, branchName, cloneUrl)
      if (baseState === 'missing') {
        if (!(await settleSession(sessionId, 'AWAITING_INPUT', null))) return null
        await publishEvent(sessionId, {
          type: 'status',
          status: 'AWAITING_INPUT',
          error: `Base branch "${baseBranch}" does not exist in ${session.repo.fullName}. Select an existing branch, then retry the session.`,
        })
        touchSandbox(acquired.managed)
        log.info('session paused, base branch missing', { sessionId, baseBranch })
        return null
      }
    }

    await commitProgress(
      sessionId,
      {
        type: 'sandbox_created',
        sandboxId: acquired.sandbox.id,
        branch: branchName,
      },
      async (tx) => {
        if (firecracker) {
          await tx.sessionAttempt.update({
            where: { id: requireAttempt(sessionId).attemptId, status: 'BOOTING' },
            data: { status: 'EXECUTING' },
          })
        } else {
          if (!localDockerHostId) throw new Error('Local Docker host identity is unavailable')
          await tx.sessionAttempt.update({
            where: {
              id: requireAttempt(sessionId).attemptId,
              status: 'EXECUTING',
              sandboxDockerHostId: localDockerHostId,
            },
            data: { sandboxContainerId: acquired.sandbox.id },
          })
        }
        await tx.session.update({
          where: { id: sessionId },
          data: {
            sandboxId: acquired.sandbox.id,
            lastActiveAt: new Date(),
            ...(askMode ? {} : { branchName }),
            ...(pinnedCommit ? { sandboxBaseCommit: pinnedCommit, baseBranch } : {}),
          },
        })
      },
    )
    firecracker?.timing?.mark('workspaceCommitted')
  } catch (error) {
    await destroySandbox(sessionId, acquired.sandbox).catch(() => {})
    throw error
  }

  return {
    repoRef,
    token,
    cloneUrl,
    sandbox: acquired.sandbox,
    managedSandbox: acquired.managed,
    branchName,
    baseBranch,
    askMode,
    checkpoints,
  }
}

async function completeSessionRun(
  sessionId: string,
  session: SessionWithRepo,
  resources: SessionResources,
  loopResult: Awaited<ReturnType<typeof runAgentLoopForSession>>['result'],
  commitRequested: boolean,
): Promise<void> {
  const { repoRef, token, cloneUrl, sandbox, managedSandbox, branchName, baseBranch, askMode } =
    resources

  if (resources.checkpoints) {
    await settleFirecrackerWorkspace(
      sessionId,
      resources.checkpoints,
      loopResult.stoppedBy === 'aborted',
    )
    return
  }

  if (loopResult.stoppedBy === 'aborted') {
    await finalizeStopped({
      sessionId,
      askMode,
      sandbox,
      managedSandbox,
      branchName,
      authUrl: cloneUrl,
    })
    return
  }
  if (askMode) return handleAskSession(sessionId, managedSandbox)

  const keepSessionOpen = [
    'finish_session',
    'max_tokens',
    'timeout',
    'token_budget',
    'consecutive_errors',
  ].includes(loopResult.stoppedBy)
  if (keepSessionOpen)
    return keepSessionOpenForInput(session, sessionId, resources, commitRequested)

  const changeStats = await getChangeStats(sandbox, baseBranch, true, cloneUrl)
  if (
    changeStats &&
    changeStats.files === 0 &&
    changeStats.additions === 0 &&
    changeStats.deletions === 0
  ) {
    if (!(await settleSession(sessionId, 'DONE', new Date()))) return
    await publishEvent(sessionId, {
      type: 'status',
      status: 'DONE',
      error: 'No changes to commit. The agent completed without modifying the repository.',
    })
    await destroySandbox(sessionId, sandbox)
    log.info('session completed with no changes', { sessionId })
    return
  }

  await pushAndNotify(sandbox, sessionId, branchName, cloneUrl)
  if (!(await settleSession(sessionId, 'AWAITING_INPUT', null))) return
  await finishWithPr({
    sessionId,
    branchName,
    base: baseBranch,
    prompt: session.prompt,
    token,
    repoRef,
    changeStats,
  })
  touchSandbox(managedSandbox)
}

async function settleFirecrackerWorkspace(
  sessionId: string,
  checkpoints: WorkspaceCheckpoints,
  stopped: boolean,
) {
  const pending = await checkpoints.capture()
  if (pending) {
    await commitProgress(sessionId, { type: 'workspace_checkpoint' }, pending.commit)
    pending.acknowledge()
  }
  if (stopped) {
    await finalizeStopped({ sessionId, askMode: true, branchName: '', authUrl: '' })
  } else if (await settleSession(sessionId, 'AWAITING_INPUT', null)) {
    await publishEvent(sessionId, { type: 'status', status: 'AWAITING_INPUT' })
  }
}

async function handleAskSession(sessionId: string, managedSandbox: ManagedSandbox): Promise<void> {
  if (!(await settleSession(sessionId, 'AWAITING_INPUT', null))) return
  await publishEvent(sessionId, { type: 'status', status: 'AWAITING_INPUT' })
  touchSandbox(managedSandbox)
  log.info('ask session answered, ready for follow-up', { sessionId })
}

async function keepSessionOpenForInput(
  session: SessionWithRepo,
  sessionId: string,
  resources: SessionResources,
  commitRequested: boolean,
): Promise<void> {
  const { sandbox, managedSandbox, branchName, baseBranch, cloneUrl, token, repoRef } = resources
  await pushAndNotify(sandbox, sessionId, branchName, cloneUrl)
  if (!(await settleSession(sessionId, 'AWAITING_INPUT', null))) return
  if (commitRequested) {
    await finishWithPr({
      sessionId,
      branchName,
      base: baseBranch,
      prompt: session.prompt,
      token,
      repoRef,
      changeStats: await getChangeStats(sandbox, baseBranch, true, cloneUrl),
    })
  } else {
    await publishEvent(sessionId, { type: 'status', status: 'AWAITING_INPUT' })
  }
  touchSandbox(managedSandbox)
  log.info('session paused, sandbox kept', { sessionId })
}

async function failSession(
  sessionId: string,
  sandbox: SandboxHandle | undefined,
  error: unknown,
): Promise<never> {
  const failureMessage =
    error instanceof ProviderError
      ? error.message
      : error instanceof WorkspaceCheckpointError
        ? error.operation === 'restore'
          ? 'Forge could not restore the saved workspace. No tools ran in the new VM.'
          : 'Forge could not save the latest edits. Any previously verified workspace checkpoint is still available.'
        : 'The session failed. Please retry.'
  log.error('session failed', {
    sessionId,
    error: redactFor(sessionId, error instanceof Error ? error.message : String(error)),
  })
  try {
    await commitProgress(
      sessionId,
      { type: 'status', status: 'FAILED', error: failureMessage },
      (tx) =>
        tx.session.update({
          where: { id: sessionId, status: { not: 'QUEUED' } },
          data: { status: 'FAILED', completedAt: new Date(), failureMessage },
        }),
    )
  } finally {
    await destroySandbox(sessionId, sandbox).catch(async (cleanupError) => {
      log.warn('session cleanup destroy failed', {
        sessionId,
        error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      })
      await requireAttemptCleanup(sessionId)
    })
  }
  throw error
}

async function loadSession(sessionId: string): Promise<SessionWithRepo | null> {
  return prisma.session.findUnique({
    where: { id: sessionId },
    include: { repo: { include: { installation: true } } },
  })
}

async function settleSession(
  sessionId: string,
  status: 'DONE' | 'AWAITING_INPUT',
  completedAt: Date | null,
): Promise<boolean> {
  if (await finalizeIfNoSteering(sessionId, status, completedAt)) return true
  await requeueForSteering(sessionId)
  return false
}
