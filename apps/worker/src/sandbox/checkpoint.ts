import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { buildReview } from './review.ts'
import { appendSessionEvent, prisma, type Prisma, type WorkspaceCheckpoint } from '@repo/db'
import type { FirecrackerSandbox } from '@repo/sandbox'
import { z } from 'zod'
import { requireAttempt, writeAttempt, assertActiveAttempt } from '../runtime/attempt.ts'
import { log } from '../runtime/log.ts'
import { CheckpointStore, checksum, type CheckpointObject } from './checkpoint-store.ts'

const FORMAT = 1
const manifest = z.strictObject({
  version: z.literal(FORMAT),
  checkpoint: z.uuid(),
  scope: z.string().regex(/^[a-f0-9]{64}$/),
  base: z.string().regex(/^[a-f0-9]{40}$/),
  files: z.array(z.strictObject({ path: z.string(), base64: z.string() })).max(128),
})

type Ownership = { userId: string; repoId: string; installationId: string }

export function checkpointScope({ userId, installationId, repoId }: Ownership, sessionId: string) {
  return checksum(Buffer.from(JSON.stringify([userId, installationId, repoId, sessionId])))
}

function checkpointKey(scope: string, id: string) {
  return `workspace/v1/${scope}/${id}`
}

export async function readCheckpointFiles(
  store: CheckpointStore,
  row: WorkspaceCheckpoint,
  scope: string,
  base: string,
) {
  if (
    row.manifestVersion !== FORMAT ||
    row.baseCommit !== base ||
    row.objectKey !== checkpointKey(scope, row.id) ||
    !row.objectVersion ||
    !row.sha256 ||
    row.sizeBytes === null
  ) {
    throw new Error('Workspace checkpoint does not match the pinned repository')
  }
  const body = await store.get({
    key: row.objectKey,
    version: row.objectVersion,
    bytes: Number(row.sizeBytes),
    sha256: row.sha256,
  })
  const parsed = manifest.parse(JSON.parse(body.toString('utf8')))
  if (parsed.checkpoint !== row.id || parsed.scope !== scope || parsed.base !== base) {
    throw new Error('Workspace checkpoint manifest binding mismatch')
  }
  return parsed.files.map(({ path, base64 }) => {
    const data = Buffer.from(base64, 'base64')
    if (data.toString('base64') !== base64) throw new Error('Invalid workspace checkpoint bytes')
    return { path, data }
  })
}

export class WorkspaceCheckpointError extends Error {
  constructor(
    readonly operation: 'save' | 'restore',
    cause: unknown,
  ) {
    super(`Could not ${operation} the verified workspace checkpoint`, { cause })
  }
}

export class WorkspaceCheckpoints {
  private readonly scope: string
  private savedRevision = 0
  private previousReview?: ReturnType<typeof buildReview>

  constructor(
    private readonly store: CheckpointStore,
    private readonly sandbox: FirecrackerSandbox,
    private readonly sessionId: string,
    ownership: Ownership,
    private readonly base: string,
  ) {
    this.scope = checkpointScope(ownership, sessionId)
  }

  async restore(signal: AbortSignal) {
    const started = performance.now()
    try {
      const restored = await this.restoreVerified(signal)
      if (restored)
        log.info('checkpoint restored', {
          sessionId: this.sessionId,
          durationMs: performance.now() - started,
        })
      return restored
    } catch (error) {
      if (signal.aborted) throw error
      throw new WorkspaceCheckpointError('restore', error)
    }
  }

  private async restoreVerified(signal: AbortSignal) {
    const lease = requireAttempt(this.sessionId)
    const row = await prisma.workspaceCheckpoint.findFirst({
      where: {
        status: 'READY',
        attempt: {
          sessionId: this.sessionId,
          generation: { lt: lease.generation },
          status: 'ENDED',
        },
      },
      orderBy: { eventSequence: 'desc' },
    })
    if (!row) {
      const previousFailure = await prisma.workspaceCheckpoint.findFirst({
        where: { attempt: { sessionId: this.sessionId, generation: { lt: lease.generation } } },
        select: { id: true },
      })
      if (previousFailure)
        throw new Error('No verified workspace checkpoint is available to restore')
      return false
    }
    const files = await readCheckpointFiles(this.store, row, this.scope, this.base)
    await this.sandbox.restoreFiles(files, signal)
    this.savedRevision = this.sandbox.workspaceRevision
    return true
  }

  async capture() {
    const revision = this.sandbox.workspaceRevision
    if (revision === this.savedRevision) return undefined
    const { attemptId } = requireAttempt(this.sessionId)
    const id = randomUUID()
    await writeAttempt(this.sessionId, async (tx) => {
      const { eventSequence } = await tx.session.findUniqueOrThrow({
        where: { id: this.sessionId },
        select: { eventSequence: true },
      })
      await tx.workspaceCheckpoint.create({
        data: { id, attemptId, baseCommit: this.base, manifestVersion: FORMAT, eventSequence },
      })
    })
    try {
      await assertActiveAttempt(this.sessionId)
      const files = await this.sandbox.captureFiles()
      const review = buildReview(files)
      const body = Buffer.from(
        JSON.stringify({
          version: FORMAT,
          checkpoint: id,
          scope: this.scope,
          base: this.base,
          files: files.map(({ path, data }) => ({ path, base64: data.toString('base64') })),
        }),
      )
      await writeAttempt(this.sessionId, (tx) =>
        tx.workspaceCheckpoint.update({
          where: { id, attemptId, status: 'CAPTURING' },
          data: { status: 'UPLOADING' },
        }),
      )
      const uploadStarted = performance.now()
      const object = await this.store.put(checkpointKey(this.scope, id), body)
      log.info('checkpoint uploaded', {
        sessionId: this.sessionId,
        bytes: body.length,
        durationMs: performance.now() - uploadStarted,
      })
      return {
        commit: (tx: Prisma.TransactionClient) => this.commit(tx, id, attemptId, object, review),
        acknowledge: () => {
          this.savedRevision = revision
          this.previousReview = review
        },
      }
    } catch (error) {
      await writeAttempt(this.sessionId, (tx) =>
        tx.workspaceCheckpoint.updateMany({
          where: { id, attemptId, status: { in: ['CAPTURING', 'UPLOADING'] } },
          data: { status: 'FAILED' },
        }),
      ).catch(() => log.warn('checkpoint failure could not be recorded', { attemptId, id }))
      throw new WorkspaceCheckpointError('save', error)
    }
  }

  private async commit(
    tx: Prisma.TransactionClient,
    id: string,
    attemptId: string,
    object: CheckpointObject,
    review: ReturnType<typeof buildReview>,
  ) {
    const sessionId = this.sessionId
    const priorFiles = new Map(this.previousReview?.map((file) => [file.path, file]))
    const changed = []
    for (const file of review) {
      if (isDeepStrictEqual(priorFiles.get(file.path), file)) priorFiles.delete(file.path)
      else changed.push({ ...file, sessionId })
    }
    const replaced = [...priorFiles.keys()]
    if (!this.previousReview || replaced.length)
      await tx.sessionDiffFile.deleteMany({
        where: { sessionId, ...(this.previousReview ? { path: { in: replaced } } : {}) },
      })
    if (changed.length) await tx.sessionDiffFile.createMany({ data: changed })
    await appendSessionEvent(tx, sessionId, requireAttempt(sessionId).generation, 'stream', {
      type: 'diff',
      files: review.map(({ path, status, additions, deletions, binary, contentTooLarge }) => ({
        path,
        status,
        additions,
        deletions,
        binary,
        contentTooLarge,
      })),
    })
    const { eventSequence } = await tx.session.findUniqueOrThrow({
      where: { id: this.sessionId },
      select: { eventSequence: true },
    })
    await tx.workspaceCheckpoint.update({
      where: { id, attemptId, status: 'UPLOADING' },
      data: {
        status: 'READY',
        eventSequence: eventSequence + 1n,
        objectKey: object.key,
        objectVersion: object.version,
        sizeBytes: BigInt(object.bytes),
        sha256: object.sha256,
      },
    })
    const prior = await tx.workspaceCheckpoint.findMany({
      where: { id: { not: id }, status: 'READY', attempt: { sessionId: this.sessionId } },
      select: { id: true, objectKey: true, objectVersion: true },
    })
    for (const item of prior) {
      if (item.objectKey && item.objectVersion) {
        await tx.checkpointDeletion.create({
          data: { objectKey: item.objectKey, objectVersion: item.objectVersion },
        })
      }
    }
    if (prior.length)
      await tx.workspaceCheckpoint.deleteMany({ where: { id: { in: prior.map(({ id }) => id) } } })
  }
}
