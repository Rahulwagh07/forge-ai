import { createHash } from 'node:crypto'
import { prisma } from '@repo/db'
import { writeAttempt } from '../../runtime/attempt.ts'
import type { SandboxHandle } from '@repo/sandbox'
import { getFileContents, getSessionDiffSnapshot } from '../../sandbox/git/index.ts'
import { publishEvent } from '../../runtime/events.ts'

export interface DiffRevisionEntry {
  fingerprint: string
  contentTooLarge: boolean
}

export type DiffRevision = Map<string, DiffRevisionEntry>

function fingerprint(patch: string) {
  return createHash('sha256').update(patch).digest('hex')
}

export async function syncDiffAfterTool(
  sandbox: SandboxHandle,
  sessionId: string,
  baseBranch: string,
  fetchBase: boolean,
  authUrl: string,
  previous: DiffRevision | undefined,
): Promise<DiffRevision> {
  const snapshot = await getSessionDiffSnapshot(sandbox, baseBranch, fetchBase, authUrl)
  const currentPaths = new Set(snapshot.files.map((file) => file.path))
  if (!previous) {
    const existing = await prisma.sessionDiffFile.findMany({
      where: { sessionId },
      select: { path: true, patch: true, contentTooLarge: true },
    })
    previous = new Map(
      existing.map((row) => [
        row.path,
        { fingerprint: fingerprint(row.patch), contentTooLarge: row.contentTooLarge },
      ]),
    )
  }
  const prior = previous
  const fingerprints = new Map(snapshot.files.map((file) => [file.path, fingerprint(file.patch)]))
  const changed = snapshot.files.filter(
    (file) => prior.get(file.path)?.fingerprint !== fingerprints.get(file.path),
  )
  const removed = [...prior.keys()].filter((path) => !currentPaths.has(path))
  if (changed.length === 0 && removed.length === 0) return prior

  const contents = await getFileContents(sandbox, baseBranch, changed)
  const revision: DiffRevision = new Map()
  for (const file of snapshot.files) {
    const digest = fingerprints.get(file.path)!
    const stored = prior.get(file.path)
    revision.set(file.path, {
      fingerprint: digest,
      contentTooLarge:
        digest === stored?.fingerprint
          ? stored.contentTooLarge
          : (contents.get(file.path)?.contentTooLarge ?? false),
    })
  }
  await writeAttempt(sessionId, async (tx) => {
    const replaced = [
      ...removed,
      ...changed.filter((file) => prior.has(file.path)).map((file) => file.path),
    ]
    if (replaced.length) {
      await tx.sessionDiffFile.deleteMany({ where: { sessionId, path: { in: replaced } } })
    }
    if (changed.length) {
      await tx.sessionDiffFile.createMany({
        data: changed.map((file) => {
          const content = contents.get(file.path)
          return {
            sessionId,
            path: file.path,
            status: file.status,
            previousPath: file.previousPath,
            additions: file.additions,
            deletions: file.deletions,
            binary: file.binary,
            patch: file.patch,
            oldContent: content?.oldContent ?? '',
            newContent: content?.newContent ?? '',
            contentTooLarge: content?.contentTooLarge ?? false,
          }
        }),
      })
    }
  })
  await publishEvent(sessionId, {
    type: 'diff',
    files: snapshot.files.map((file) => ({
      path: file.path,
      status: file.status,
      previousPath: file.previousPath,
      additions: file.additions,
      deletions: file.deletions,
      binary: file.binary,
      contentTooLarge: revision.get(file.path)?.contentTooLarge ?? false,
    })),
    totals: snapshot.totals,
  })
  return revision
}
