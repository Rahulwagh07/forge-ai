import { randomUUID } from 'node:crypto'
import { buildReview } from './review.ts'
import { appendSessionEvent, prisma, type Prisma } from '@repo/db'
import type { FirecrackerSandbox } from '@repo/sandbox'
import { z } from 'zod'
import { requireAttempt, writeAttempt, assertActiveAttempt } from '../runtime/attempt.ts'
import { log } from '../runtime/log.ts'
import {
  CheckpointStore,
  checksum,
  MAX_CHECKPOINT_BYTES,
  type CheckpointObject,
} from './checkpoint-store.ts'

const FORMAT = 1
const manifest = z.strictObject({
  version: z.literal(FORMAT),
  checkpoint: z.uuid(),
  scope: z.string().regex(/^[a-f0-9]{64}$/),
  base: z.string().regex(/^[a-f0-9]{40}$/),
  files: z.array(z.strictObject({ path: z.string(), base64: z.string() })).max(128),
})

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
    ownership: { userId: string; repoId: string; installationId: string },
    private readonly base: string,
  ) {
    this.scope = checksum(
      Buffer.from(
        JSON.stringify([ownership.userId, ownership.installationId, ownership.repoId, sessionId]),
      ),
    )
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
    if (
      row.manifestVersion !== FORMAT ||
      row.baseCommit !== this.base ||
      row.objectKey !== this.key(row.id) ||
      !row.objectVersion ||
      !row.sha256 ||
      row.sizeBytes === null ||
      row.sizeBytes < 1n ||
      row.sizeBytes > BigInt(MAX_CHECKPOINT_BYTES)
    ) {
      throw new Error('Workspace checkpoint does not match the pinned repository')
    }
    const body = await this.store.get({
      key: row.objectKey,
      version: row.objectVersion,
      bytes: Number(row.sizeBytes),
      sha256: row.sha256,
    })
    const parsed = manifest.parse(JSON.parse(body.toString('utf8')))
    if (parsed.checkpoint !== row.id || parsed.scope !== this.scope || parsed.base !== this.base) {
      throw new Error('Workspace checkpoint manifest binding mismatch')
    }
    const files = parsed.files.map(({ path, base64 }) => {
      const data = Buffer.from(base64, 'base64')
      if (data.toString('base64') !== base64) throw new Error('Invalid workspace checkpoint bytes')
      return { path, data }
    })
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
      const object = await this.store.put(this.key(id), body)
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
      ).catch(() => {})
      throw new WorkspaceCheckpointError('save', error)
    }
  }

  private key(id: string) {
    return `workspace/v1/${this.scope}/${id}`
  }

  private async commit(
    tx: Prisma.TransactionClient,
    id: string,
    attemptId: string,
    object: CheckpointObject,
    review: ReturnType<typeof buildReview>,
  ) {
    const sessionId = this.sessionId
    const priorFiles = new Map(this.previousReview?.map((f) => [f.path, f]))
    const changed = review.filter(
      (row) => JSON.stringify(priorFiles.get(row.path)) !== JSON.stringify(row),
    )
    const retained = new Set(review.map((f) => f.path))
    const obsolete = [...priorFiles.keys()].filter((path) => !retained.has(path))
    const replaced = [
      ...obsolete,
      ...changed.filter((f) => priorFiles.has(f.path)).map((f) => f.path),
    ]
    if (!this.previousReview || replaced.length)
      await tx.sessionDiffFile.deleteMany({
        where: { sessionId, ...(this.previousReview ? { path: { in: replaced } } : {}) },
      })
    if (changed.length)
      await tx.sessionDiffFile.createMany({ data: changed.map((row) => ({ ...row, sessionId })) })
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
