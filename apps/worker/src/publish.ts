import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  prisma,
  publicationReview,
  appendSessionEvent,
  type Publication,
  type PublicationState,
} from '@repo/db'
import { loadAppConfigFromEnv, mintRepositoryInstallationToken, parseRepoRef } from '@repo/github'
import { CheckpointStore, checkpointStoreConfig, checksum } from './sandbox/checkpoint-store.ts'
import { readProtected } from './sandbox/firecracker.ts'
import { buildReview } from './sandbox/review.ts'

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Publication guard failed')
}
const checkpointSchema = z.strictObject({
  version: z.literal(1),
  scope: z.string(),
  base: z.string(),
  checkpoint: z.uuid(),
  files: z.array(z.strictObject({ path: z.string(), base64: z.string() })).max(128),
})

async function approved(p: Publication) {
  const review = await publicationReview(prisma, p.sessionId, p.userId)
  check(review && review.publicationId === p.id && review.binding.reviewDigest === p.reviewDigest)
  for (const [key, value] of Object.entries(review.binding))
    check(p[key as keyof Publication] === value)
  return review
}

async function verifiedChanges(p: Publication) {
  const { files, checkpoint: c } = await approved(p)
  const config = checkpointStoreConfig.parse(
    JSON.parse(readProtected(process.env.FORGE_PUBLISHER_CHECKPOINTS!)),
  )
  const store = new CheckpointStore(
    config,
    config.type === 'local' ? Buffer.from(readProtected(config.keyFile).trim(), 'hex') : undefined,
  )
  const scope = checksum(
    Buffer.from(JSON.stringify([p.userId, p.installationId, p.repoId, p.sessionId])),
  )
  check(c.objectKey === 'workspace/v1/' + scope + '/' + c.id && c.objectVersion && c.sizeBytes)
  const bytes = await store.get({
    key: c.objectKey,
    version: c.objectVersion,
    bytes: Number(c.sizeBytes),
    sha256: p.digest,
  })
  const manifest = checkpointSchema.parse(JSON.parse(bytes.toString()))
  check(
    manifest.scope === scope &&
      manifest.checkpoint === p.checkpointId &&
      manifest.base === p.baseCommit,
  )
  const changes = new Map(manifest.files.map((f) => [f.path, f.base64]))
  check(changes.size === manifest.files.length)
  for (const f of files) {
    check(
      f.newContent !== null &&
        f.oldContent !== null &&
        changes.get(f.path) === Buffer.from(f.newContent).toString('base64'),
    )
    const [expected] = buildReview([
      {
        path: f.path,
        data: Buffer.from(f.newContent),
        original: f.status === 'created' ? undefined : Buffer.from(f.oldContent),
      },
    ])
    check(expected?.patch === f.patch)
  }
  return files
}

function blob(text: string) {
  return createHash('sha1')
    .update('blob ' + Buffer.byteLength(text) + '\0')
    .update(text)
    .digest('hex')
}

// Each external effect has a single winner. A restarted process only observes
// an in-flight effect and never replays a POST with an unknown outcome.
async function advance(p: Publication, state: PublicationState, commitSha = p.commitSha) {
  const result = await prisma.publication.updateMany({
    where: { id: p.id, state: p.state, expiresAt: { gt: new Date() } },
    data: { state, commitSha },
  })
  check(result.count === 1)
  p.state = state
  p.commitSha = commitSha
}

async function finish(
  p: Publication,
  state: 'BLOCKED' | 'AMBIGUOUS' | 'PUBLISHED',
  prNumber?: number,
) {
  await prisma.$transaction(async (tx) => {
    const done = await tx.publication.updateMany({
      where: { id: p.id, state: p.state },
      data: { state, prNumber },
    })
    if (!done.count) return
    await tx.session.update({
      where: { id: p.sessionId, publicationId: p.id },
      data: {
        publicationId: null,
        ...(prNumber
          ? {
              prUrl: 'https://github.com/' + p.fullName + '/pull/' + prNumber,
              branchName: p.destination,
              branchPushed: true,
            }
          : {}),
      },
    })
    await appendSessionEvent(tx, p.sessionId, p.generation, 'publication_result', {
      publicationId: p.id,
      state,
      prNumber: prNumber ?? null,
    })
  })
  console.log(JSON.stringify({ state, prNumber }))
}

async function publish(p: Publication) {
  if (!['APPROVED', 'PREPARING', 'CREATING_REF', 'CREATING_PR'].includes(p.state)) return
  // A second invoker must not interfere with a live preparation.
  if (p.state === 'PREPARING' && p.expiresAt > new Date()) return
  if ((p.state === 'PREPARING' || p.state === 'APPROVED') && p.expiresAt <= new Date())
    return finish(p, 'BLOCKED')
  const preparing = p.state === 'APPROVED'
  if (preparing && p.expiresAt > new Date()) await advance(p, 'PREPARING')
  try {
    const files = await verifiedChanges(p)
    const { owner, repo } = parseRepoRef(p.fullName)
    check(p.fullName === owner + '/' + repo && p.base !== p.destination && /^[\w.-]+$/.test(p.base))
    const installation = await prisma.githubInstallation.findFirstOrThrow({
      where: {
        id: p.installationId,
        revision: p.installationRevision,
        userId: p.userId,
        revokedAt: null,
      },
    })
    const token = await mintRepositoryInstallationToken(loadAppConfigFromEnv(), {
      installationId: installation.installationId,
      repositoryId: p.githubRepoId,
      readOnly: p.state === 'CREATING_PR' || p.expiresAt <= new Date(),
    })
    const endpoint = 'https://api.github.com/repos/' + p.fullName
    async function github(path: string, body?: object, optional = false) {
      if (body) {
        check(p.expiresAt > new Date())
        await approved(p)
        const live = await prisma.publication.findUniqueOrThrow({ where: { id: p.id } })
        check(live.state === p.state && live.expiresAt > new Date())
      }
      const res = await fetch(endpoint + path, {
        redirect: 'error',
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: 'Bearer ' + token,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15000),
      })
      if (optional && res.status === 404) return null
      check(res.ok)
      return res.json() as Promise<any>
    }
    const repository = await github('')
    check(
      repository.id === Number(p.githubRepoId) &&
        repository.full_name === p.fullName &&
        repository.default_branch !== p.destination,
    )
    const baseCurrent = async () =>
      check((await github('/git/ref/heads/' + p.base)).object.sha === p.baseCommit)
    const refPath = '/git/ref/heads/' + p.destination
    if (p.state === 'PREPARING') {
      check(preparing && p.expiresAt > new Date())
      await baseCurrent()
      check((await github(refPath, undefined, true)) === null)
      const parent = await github('/git/commits/' + p.baseCommit)
      const tree = await github('/git/trees/' + parent.tree.sha + '?recursive=1')
      check(tree.truncated === false && tree.sha === parent.tree.sha && tree.tree.length <= 8192)
      const entries = new Map<string, { sha: string; mode: string }>()
      for (const entry of tree.tree) {
        check(!/^\.github\/workflows(?:\/|$)/i.test(entry.path))
        entries.set(entry.path, entry)
      }
      const edits = files.map((f) => {
        const entry = entries.get(f.path)
        check(
          f.status === 'created'
            ? !entry
            : entry?.mode === '100644' && entry.sha === blob(f.oldContent!),
        )
        const parts = f.path.split('/')
        for (let i = 1; i < parts.length; i++) {
          const dir = entries.get(parts.slice(0, i).join('/'))
          check(!dir || dir.mode === '040000')
        }
        return { path: f.path, mode: '100644', type: 'blob', content: f.newContent }
      })
      const next = await github('/git/trees', { base_tree: tree.sha, tree: edits })
      const commit = await github('/git/commits', {
        message: 'update reviewed documentation',
        tree: next.sha,
        parents: [p.baseCommit],
      })
      check(
        /^[a-f0-9]{40}$/.test(commit.sha) &&
          commit.tree.sha === next.sha &&
          commit.parents.length === 1 &&
          commit.parents[0].sha === p.baseCommit,
      )
      await baseCurrent()
      await advance(p, 'CREATING_REF', commit.sha)
      await github('/git/refs', { ref: 'refs/heads/' + p.destination, sha: p.commitSha })
      if (process.env.NODE_ENV === 'test' && process.env.FORGE_TEST_LOSE_RESPONSE === 'ref') return
    }
    check(p.commitSha)
    const head = await github(refPath, undefined, true)
    if (!head && p.expiresAt > new Date()) return
    check(head?.object.sha === p.commitSha)
    const query = new URLSearchParams({
      head: owner + ':' + p.destination,
      base: p.base,
      state: 'all',
    })
    const pulls = await github('/pulls?' + query)
    if (!pulls.length && p.state === 'CREATING_REF') {
      await baseCurrent()
      await advance(p, 'CREATING_PR')
      await github('/pulls', {
        title: 'Review documentation changes',
        head: p.destination,
        base: p.base,
        draft: true,
        maintainer_can_modify: false,
      })
      if (process.env.NODE_ENV === 'test' && process.env.FORGE_TEST_LOSE_RESPONSE === 'pr') return
      return publish(p)
    }
    if (!pulls.length && p.expiresAt > new Date()) return
    check(pulls.length === 1)
    const [pr] = pulls
    check(
      pr.draft === true &&
        pr.state === 'open' &&
        pr.head.repo.id === repository.id &&
        pr.base.repo.id === repository.id &&
        pr.head.ref === p.destination &&
        pr.head.sha === p.commitSha &&
        pr.base.ref === p.base &&
        pr.base.sha === p.baseCommit &&
        Number.isSafeInteger(pr.number),
    )
    await finish(p, 'PUBLISHED', pr.number)
  } catch {
    if (p.state === 'PREPARING' || p.state === 'APPROVED') await finish(p, 'BLOCKED')
    else if (p.expiresAt <= new Date()) await finish(p, 'AMBIGUOUS')
    else console.error('Remote outcome pending reconciliation')
    process.exitCode = 1
  }
}

async function main() {
  const id = process.argv[2] === '--watch' ? undefined : process.argv[2]
  const intent = id
    ? await prisma.publication.findUniqueOrThrow({ where: { id: z.uuid().parse(id) } })
    : await prisma.publication.findFirst({
        where: {
          OR: [
            { state: 'APPROVED' },
            { state: 'PREPARING', expiresAt: { lte: new Date() } },
            {
              state: { in: ['CREATING_REF', 'CREATING_PR'] },
              updatedAt: { lt: new Date(Date.now() - 30000) },
            },
          ],
        },
        orderBy: { updatedAt: 'asc' },
      })
  if (intent) {
    if (intent.state === 'CREATING_REF' || intent.state === 'CREATING_PR') {
      const claimed = await prisma.publication.updateMany({
        where: { id: intent.id, state: intent.state, updatedAt: intent.updatedAt },
        data: { updatedAt: new Date() },
      })
      if (!claimed.count) return
    }
    await publish(intent)
  }
}
async function serve() {
  if (process.argv[2] !== '--watch') return main()
  check(process.env.FORGE_PUBLICATION_TARGET && process.env.FORGE_PUBLISHER_CHECKPOINTS)
  checkpointStoreConfig.parse(JSON.parse(readProtected(process.env.FORGE_PUBLISHER_CHECKPOINTS)))
  loadAppConfigFromEnv()
  let stopping = false
  const stop = () => {
    stopping = true
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  while (!stopping) {
    await main().catch(() => console.error('Publication poll failed'))
    if (!stopping) await delay(2000)
  }
}
serve()
  .catch(() => {
    console.error('Publisher unavailable')
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
