import { prisma } from '@repo/db'
import { getSandboxProvider } from '@repo/sandbox'
import { env } from '../env.ts'
import type { SandboxHandle, SandboxProvider } from '@repo/sandbox'
import { log } from '../runtime/log.ts'
import { reconcileLocalAttempts } from '../runtime/reconcile.ts'
import { GIT_IDENTITY } from '../constants.ts'

let provider: SandboxProvider | undefined
const getProvider = () => (provider ??= getSandboxProvider())

export type ManagedSandbox = {
  sandbox: SandboxHandle
  lastUsedAt: number
}

const managedSandboxes = new Map<string, ManagedSandbox>()

export function touchSandbox(managed: ManagedSandbox | undefined): void {
  if (managed) managed.lastUsedAt = Date.now()
}

export async function destroySandbox(
  sessionId: string,
  sandbox: SandboxHandle | undefined,
): Promise<void> {
  if (!sandbox) return
  const managed = managedSandboxes.get(sessionId)
  if (managed?.sandbox === sandbox) managedSandboxes.delete(sessionId)
  await sandbox.destroy()
}

export function startSandboxCleanup(): () => void {
  const intervalMs = env.SANDBOX_REAPER_INTERVAL_MS
  const timer = setInterval(() => {
    void destroyIdleSandboxes()
  }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

/** Destroys the session's sandbox whether this process owns it or it is orphaned. */
export async function destroySessionSandbox(sessionId: string): Promise<void> {
  const managed = managedSandboxes.get(sessionId)
  if (managed) {
    managedSandboxes.delete(sessionId)
    await managed.sandbox.destroy()
    return
  }
  const orphan = (await getProvider().listSandboxes()).find((s) => s.sessionId === sessionId)
  if (orphan) await getProvider().destroySandbox(orphan.id)
}

/**
 * Periodically ends docker attempts left behind by a dead worker. Attempts are
 * only released after their sandbox cleanup is confirmed.
 */
export function startLocalAttemptRecovery(intervalMs = 10_000): () => void {
  const sweep = () =>
    reconcileLocalAttempts(destroySessionSandbox)
      .then((recovered) => {
        if (recovered) log.info('recovered interrupted local attempt')
      })
      .catch((error) =>
        log.warn('local attempt recovery failed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      )
  const timer = setInterval(sweep, intervalMs)
  timer.unref?.()
  void sweep()
  return () => clearInterval(timer)
}

async function destroyIdleSandboxes(): Promise<void> {
  const now = Date.now()
  const idleTimeoutMs = env.SANDBOX_IDLE_TIMEOUT_MS

  for (const [sessionId, managed] of managedSandboxes) {
    if (now - managed.lastUsedAt < idleTimeoutMs) continue

    const session = await prisma.session
      .findUnique({
        where: { id: sessionId },
        select: { status: true, generation: true },
      })
      .catch(() => null)
    if (!session || session.status === 'RUNNING' || session.status === 'QUEUED') continue
    if (managedSandboxes.get(sessionId) !== managed) continue

    managedSandboxes.delete(sessionId)
    try {
      await managed.sandbox.destroy()
    } catch (error) {
      log.error('failed to reap idle sandbox', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
      continue
    }
    await markSessionPaused(sessionId, session.generation, managed.sandbox.id).catch((error) =>
      log.warn('failed to mark session paused after reap', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
    log.info('reaped idle sandbox', { sessionId })
  }

  await destroyOrphanedContainers(now, idleTimeoutMs)
}

async function destroyOrphanedContainers(now: number, idleTimeoutMs: number): Promise<void> {
  try {
    const orphans = await getProvider().listSandboxes()
    for (const orphan of orphans) {
      const managed = managedSandboxes.get(orphan.sessionId)
      if (managed?.sandbox.id === orphan.id) continue // this process still owns it

      const session = await prisma.session
        .findUnique({
          where: { id: orphan.sessionId },
          select: { status: true, lastActiveAt: true, generation: true },
        })
        .catch(() => null)
      if (!session) continue
      if (session.status === 'RUNNING' || session.status === 'QUEUED') continue
      if (
        session.status === 'AWAITING_INPUT' &&
        now - session.lastActiveAt.getTime() < idleTimeoutMs
      )
        continue

      await getProvider().destroySandbox(orphan.id)
      await markSessionPaused(orphan.sessionId, session.generation, orphan.id).catch((error) =>
        log.warn('failed to mark orphan session paused', {
          sessionId: orphan.sessionId,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
      log.info('swept orphan sandbox', { sessionId: orphan.sessionId, sandboxId: orphan.id })
    }
  } catch (error) {
    log.error('orphan sweep failed', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

async function markSessionPaused(
  sessionId: string,
  generation: number,
  sandboxId: string,
): Promise<void> {
  await prisma.session.updateMany({
    where: {
      id: sessionId,
      generation,
      sandboxId,
      status: 'AWAITING_INPUT',
      attempts: { none: { status: { not: 'ENDED' } } },
    },
    data: { status: 'PAUSED', sandboxId: null, lastActiveAt: new Date() },
  })
}

interface AcquireSandboxOptions {
  sessionId: string
  askMode: boolean
  resumeMode: boolean
  repoCloneUrl: string
  branchName: string
  baseBranch?: string | null
  gitToken: string
}

export async function acquireSandbox(
  opts: AcquireSandboxOptions,
): Promise<{ sandbox: SandboxHandle; managed: ManagedSandbox }> {
  const { sessionId, askMode, resumeMode, repoCloneUrl, branchName, baseBranch } = opts

  const existing = managedSandboxes.get(sessionId)
  if (existing) {
    touchSandbox(existing)
    log.info('reusing sandbox', { sessionId, sandboxId: existing.sandbox.id })
    return { sandbox: existing.sandbox, managed: existing }
  }

  log.info('creating sandbox', { sessionId, askMode, resumeMode, branchName, baseBranch })
  const sandbox = await getProvider().create({
    repoCloneUrl,
    ...(askMode
      ? baseBranch
        ? { branch: baseBranch }
        : {}
      : resumeMode
        ? { branch: branchName }
        : {
            ...(baseBranch ? { branch: baseBranch } : {}),
            createBranch: branchName,
          }),
    sessionId,
    env: sandboxGitEnv(opts.gitToken),
  })

  const managed: ManagedSandbox = {
    sandbox,
    lastUsedAt: Date.now(),
  }
  managedSandboxes.set(sessionId, managed)
  return { sandbox, managed }
}

function sandboxGitEnv(gitToken: string): Record<string, string> {
  return {
    FORGE_GIT_TOKEN: gitToken,
    GIT_AUTHOR_NAME: GIT_IDENTITY.name,
    GIT_AUTHOR_EMAIL: GIT_IDENTITY.email,
    GIT_COMMITTER_NAME: GIT_IDENTITY.name,
    GIT_COMMITTER_EMAIL: GIT_IDENTITY.email,
  }
}
