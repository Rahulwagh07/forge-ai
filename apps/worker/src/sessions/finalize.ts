import { assertActiveAttempt, writeAttempt } from '../runtime/attempt.ts'
import { installationOctokit, findOrCreatePr, type RepoRef } from '@repo/github'
import type { SandboxHandle } from '@repo/sandbox'
import { publishEvent } from '../runtime/events.ts'
import { runInRepo } from '../sandbox/git/index.ts'
import { shellQuote } from '@repo/sandbox'
import { log } from '../runtime/log.ts'

interface ChangeStats {
  files: number
  additions: number
  deletions: number
}

export async function finalizeIfNoSteering(
  sessionId: string,
  status: 'DONE' | 'AWAITING_INPUT',
  completedAt: Date | null,
): Promise<boolean> {
  const rows = await writeAttempt(
    sessionId,
    (tx) => tx.$queryRaw<{ id: string }[]>`
    UPDATE "Session" s
    SET "status" = ${status}::"SessionStatus", "completedAt" = ${completedAt}, "lastActiveAt" = now()
    WHERE s."id" = ${sessionId}
      AND s."status" = 'RUNNING'
      AND NOT EXISTS (
        SELECT 1 FROM "SessionStep" st
        WHERE st."sessionId" = s."id"
          AND st."type" = 'STEERING'
          AND st."consumedAt" IS NULL
      )
    RETURNING s."id"`,
  )
  return rows.length > 0
}

// pause without requeueing so the run
// does not immediately restart. Unconsumed steering messages is replayed on next resume
export async function finalizeStoppedSession(sessionId: string): Promise<void> {
  await writeAttempt(sessionId, (tx) =>
    tx.session.updateMany({
      where: { id: sessionId, status: 'RUNNING' },
      data: { status: 'AWAITING_INPUT', lastActiveAt: new Date() },
    }),
  )
}

export async function requeueForSteering(sessionId: string): Promise<void> {
  await writeAttempt(sessionId, (tx) =>
    tx.session.update({
      where: { id: sessionId },
      data: { status: 'QUEUED', completedAt: null, lastActiveAt: new Date() },
    }),
  )
  log.info('requeued session for steering', { sessionId })
}

export async function pushAndNotify(
  sandbox: SandboxHandle,
  sessionId: string,
  branchName: string,
  authUrl: string,
): Promise<void> {
  await assertActiveAttempt(sessionId)
  const result = await runInRepo(
    sandbox,
    `git push ${shellQuote(authUrl)} ${shellQuote(branchName)}`,
  )
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to push branch ${branchName} (exit ${result.exitCode}):\n${result.stdout}\n${result.stderr}`,
    )
  }
  await writeAttempt(sessionId, (tx) =>
    tx.session.update({
      where: { id: sessionId },
      data: { branchPushed: true },
    }),
  )
  await publishEvent(sessionId, { type: 'branch_pushed', branch: branchName })
}

function isMissingBaseError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const record = err as Record<string, unknown>
  if (record.status !== 422) return false
  const pools: unknown[] = [record.errors, record.data]
  const response = record.response
  if (typeof response === 'object' && response !== null) {
    const responseRecord = response as Record<string, unknown>
    pools.push(responseRecord.errors)
    const data = responseRecord.data
    if (typeof data === 'object' && data !== null) {
      pools.push((data as Record<string, unknown>).errors)
    }
  }
  return pools.some(
    (pool) =>
      Array.isArray(pool) &&
      pool.some(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          (entry as Record<string, unknown>).resource === 'PullRequest' &&
          (entry as Record<string, unknown>).field === 'base' &&
          (entry as Record<string, unknown>).code === 'invalid',
      ),
  )
}
function prTitle(prompt: string): string {
  const normalized = prompt.trim().replace(/\s+/g, ' ')
  return normalized.length > 72 ? `${normalized.slice(0, 69)}...` : normalized
}

export async function finishWithPr(opts: {
  sessionId: string
  branchName: string
  base: string
  prompt: string
  token: string
  repoRef: RepoRef
  changeStats: ChangeStats | null
}): Promise<void> {
  const { sessionId, branchName, base, prompt, token, repoRef, changeStats } = opts

  await assertActiveAttempt(sessionId)
  log.info('creating PR', { sessionId })
  let pr: { url: string; created: boolean }
  try {
    pr = await findOrCreatePr(installationOctokit(token), repoRef, {
      title: prTitle(prompt),
      body: `This PR was created by an AI agent session.\n\n**Prompt:** ${prompt}\n\n**Session ID:** ${sessionId}`,
      head: branchName,
      base,
    })
  } catch (err) {
    if (!isMissingBaseError(err)) throw err
    log.warn('base branch missing at PR time, branch pushed without PR', { sessionId, base })
    await publishEvent(sessionId, {
      type: 'status',
      status: 'AWAITING_INPUT',
      error: `Branch ${branchName} is pushed, but no pull request was opened: base branch "${base}" does not exist. Create it, then retry the session.`,
    })
    return
  }

  await writeAttempt(sessionId, (tx) =>
    tx.session.updateMany({
      where: { id: sessionId, status: 'AWAITING_INPUT' },
      data: {
        prUrl: pr.url,
        completedAt: null,
        lastActiveAt: new Date(),
      },
    }),
  )
  await publishEvent(sessionId, {
    type: 'pr_created',
    prUrl: pr.url,
    branch: branchName,
    title: prTitle(prompt),
    ...changeStats,
  })
  await publishEvent(sessionId, { type: 'status', status: 'AWAITING_INPUT' })

  log.info('session paused with PR', { sessionId, prUrl: pr.url })
}
