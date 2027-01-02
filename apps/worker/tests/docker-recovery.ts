// Run with bun against an empty, migrated local forge_recovery_test database.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock } from 'bun:test'
import { claimSessionAttempt, prisma, recordRunnerReady } from '@repo/db'
import {
  beginAttemptCleanup,
  readAttemptControls,
  renewAttemptLeases,
  runWithAttempt,
} from '../src/runtime/attempt.ts'
import { reconcileLocalAttempts, reconcileRunner } from '../src/runtime/reconcile.ts'

const url = new URL(process.env.DATABASE_URL!)
assert.equal(url.hostname, '127.0.0.1')
assert.equal(url.pathname, '/forge_recovery_test')
assert.equal(await prisma.user.count(), 0)
const runner = { runnerId: randomUUID(), bootId: randomUUID(), releaseSha256: 'f'.repeat(64) }
const host = 'local-daemon'
const id = randomUUID()
const sandbox = { id: '0123456789ab' }
const controller = new AbortController()
process.env.OPENCODE_API_KEY = 'fixture'
const github = await import('@repo/github')
mock.module('@repo/github', () => ({
  ...github,
  loadAppConfigFromEnv: () => ({}),
  mintRepositoryInstallationToken: async () => 'fixture',
  parseRepoRef: () => ({}),
  tokenEmbedUrl: () => 'fixture',
}))
mock.module('@repo/redis', () => ({
  PubSub: class {
    async publish() {}
  },
  SESSION_QUEUE_CHANNEL: 'unused',
}))
mock.module('../src/sandbox/manager.ts', () => ({
  getLocalSandboxHostId: async () => host,
  acquireSandbox: async () => {
    controller.abort()
    return { sandbox, managed: { sandbox } }
  },
  touchSandbox() {},
  async destroySandbox() {},
}))
mock.module('../src/sessions/stop.ts', () => ({ async finalizeStopped() {} }))
const { runSession } = await import('../src/sessions/run.ts')

const destroyed: string[] = []
let boxes: Array<{ id: string; sessionId: string; attemptId?: string }> = []
const provider = {
  listSandboxes: async () => boxes,
  destroySandbox: async (target: string) => {
    destroyed.push(target)
  },
}
const sweep = () => reconcileLocalAttempts(host, provider)
const expire = (attemptId: string) =>
  prisma.sessionAttempt.update({
    where: { id: attemptId },
    data: { leaseExpiresAt: new Date(0) },
  })
async function claim() {
  const session = await prisma.session.create({
    data: { userId: id, repoId: id, prompt: 'fixture', mode: 'ASK' },
  })
  const result = await claimSessionAttempt('worker', 60000, undefined, host)
  assert.equal(result?.lease.sessionId, session.id)
  return result!.lease
}

try {
  await prisma.user.create({
    data: {
      id,
      email: id + '@example.invalid',
      googleId: id,
      installations: {
        create: {
          id,
          installationId: id,
          accountLogin: id,
          accountType: 'User',
          repos: { create: { id, githubRepoId: 1n, fullName: 'test/repo', defaultBranch: 'main' } },
        },
      },
    },
  })
  const setup = await claim()
  const ids = [setup.attemptId]
  assert.deepEqual(await readAttemptControls('worker', ids), [
    { id: setup.attemptId, shouldStop: false },
  ])
  assert.equal((await renewAttemptLeases('worker', ids, 60000)).length, 1)
  assert.deepEqual(await renewAttemptLeases('other', ids, 60000), [])
  await prisma.githubInstallation.update({ where: { id }, data: { revokedAt: new Date() } })
  assert.deepEqual(await readAttemptControls('worker', ids), [
    { id: setup.attemptId, shouldStop: true },
  ])
  assert.deepEqual(await renewAttemptLeases('worker', ids, 60000), [])
  await prisma.githubInstallation.update({ where: { id }, data: { revokedAt: null } })
  await runWithAttempt(
    setup,
    () => true,
    () => runSession(setup.sessionId, controller),
  )
  const saved = await prisma.sessionAttempt.findUniqueOrThrow({ where: { id: setup.attemptId } })
  assert.equal(saved.status, 'EXECUTING')
  assert.equal(saved.sandboxContainerId, sandbox.id)
  assert.equal(await sweep(), false)
  await expire(setup.attemptId)
  assert.equal(await reconcileLocalAttempts('other-host', provider), false)
  assert.equal(await sweep(), true)
  assert.deepEqual(destroyed, [sandbox.id])

  const early = await claim()
  const expired = await expire(early.attemptId)
  assert.equal(expired.sandboxDockerHostId, host)
  assert.equal(await reconcileLocalAttempts('other-host', provider), false)
  assert.equal(
    await reconcileLocalAttempts(host, {
      ...provider,
      listSandboxes: async () => {
        throw new Error('daemon unavailable')
      },
    }),
    false,
  )
  assert.equal(await sweep(), true)
  const paused = await prisma.session.findUniqueOrThrow({ where: { id: early.sessionId } })
  assert.equal(paused.status, 'PAUSED')
  assert.equal(destroyed.length, 1)

  await prisma.session.update({ where: { id: early.sessionId }, data: { status: 'QUEUED' } })
  const resumed = await claimSessionAttempt('resumed', 60000, undefined, host)
  assert.equal(resumed?.lease.sessionId, early.sessionId)
  assert.equal(resumed?.lease.generation, early.generation + 1)
  await expire(resumed!.lease.attemptId)
  assert.equal(await sweep(), true)

  const clone = await claim()
  await expire(clone.attemptId)
  boxes = [
    { sessionId: clone.sessionId, attemptId: randomUUID(), id: 'unrelated' },
    { sessionId: clone.sessionId, attemptId: clone.attemptId, id: 'cloning' },
  ]
  assert.equal(
    await reconcileLocalAttempts(host, {
      ...provider,
      destroySandbox: async () => {
        throw new Error('daemon unavailable')
      },
    }),
    false,
  )
  const retry = await prisma.sessionAttempt.findUniqueOrThrow({ where: { id: clone.attemptId } })
  assert.equal(retry.status, 'CLEANING')
  assert.equal(retry.sandboxContainerId, 'cloning')
  assert.equal(await sweep(), false)
  await prisma.sessionAttempt.update({ where: { id: retry.id }, data: { cleanupRetryAt: null } })
  await Promise.all([sweep(), sweep()])
  assert.deepEqual(destroyed, [sandbox.id, 'cloning'])

  const legacy = await claim()
  await prisma.sessionAttempt.update({
    where: { id: legacy.attemptId },
    data: { sandboxDockerHostId: null, leaseExpiresAt: new Date(0) },
  })
  await prisma.session.update({ where: { id: legacy.sessionId }, data: { sandboxId: sandbox.id } })
  assert.equal(await sweep(), false)
  boxes = [{ sessionId: legacy.sessionId, id: sandbox.id + 'abcdef' }]
  assert.equal(await sweep(), true)
  assert.equal(destroyed.at(-1), boxes[0]!.id)
  // Before the identity migration, a crash during authentication left all
  // three identity fields empty. A successful inventory can find no sandbox.
  const beforeAuth = await claim()
  await prisma.sessionAttempt.update({
    where: { id: beforeAuth.attemptId },
    data: { sandboxDockerHostId: null, leaseExpiresAt: new Date(0) },
  })
  boxes = []
  const removed = destroyed.length
  assert.equal(await sweep(), true)
  assert.equal(destroyed.length, removed)
  const recovered = await prisma.session.findUniqueOrThrow({ where: { id: beforeAuth.sessionId } })
  assert.equal(recovered.status, 'PAUSED')

  const ambiguous = await claim()
  await expire(ambiguous.attemptId)
  boxes = [
    { sessionId: ambiguous.sessionId, id: 'unrelated-old-container' },
    { sessionId: ambiguous.sessionId, id: sandbox.id + 'fedcba' },
  ]
  assert.equal(await sweep(), false)
  assert.equal(destroyed.length, removed)
  await prisma.session.update({
    where: { id: ambiguous.sessionId },
    data: { sandboxId: sandbox.id },
  })
  assert.equal(await sweep(), true)
  assert.deepEqual(destroyed.slice(removed), [boxes[1]!.id])
  assert.equal(await prisma.sessionAttempt.count({ where: { status: { not: 'ENDED' } } }), 0)
  console.log('Docker setup and interrupted-attempt recovery passed')

  assert.ok(await recordRunnerReady(runner))
  const remote = await prisma.session.create({ data: { userId: id, repoId: id, prompt: 'runner' } })
  const claimed = await claimSessionAttempt('worker', 60000, runner)
  assert(claimed?.lease.firecracker)
  const { attemptId, generation, firecracker } = claimed.lease
  await beginAttemptCleanup(claimed.lease)
  const cleaned: string[] = []
  const recover = () =>
    reconcileRunner({
      runner,
      connection: {
        forAttempt(binding) {
          assert.equal(binding.attempt_id, attemptId)
          assert.equal(binding.reservation_id, firecracker.reservationId)
          assert.equal(binding.generation, generation)
          assert.equal(binding.host.runner_id, runner.runnerId)
          assert.equal(binding.host.boot_id, runner.bootId)
          return {
            async destroy(target) {
              cleaned.push(target)
            },
          }
        },
      },
    })
  assert.equal(await recover(), false)
  await prisma.sessionAttempt.update({
    where: { id: attemptId },
    data: { cleanupRetryAt: new Date(0), leaseExpiresAt: new Date(0) },
  })
  const outcomes = await Promise.all([recover(), recover()])
  assert.equal(outcomes.filter(Boolean).length, 1)
  assert.deepEqual(cleaned, [attemptId])
  const recoveredSession = await prisma.session.findUniqueOrThrow({ where: { id: remote.id } })
  assert.equal(recoveredSession.status, 'PAUSED')
  console.log('Concurrent runner recovery passed')
} finally {
  await prisma.runnerEnrollment.deleteMany({ where: { runnerId: runner.runnerId } })
  await prisma.sessionAttempt.deleteMany({ where: { session: { userId: id } } })
  await prisma.session.deleteMany({ where: { userId: id } })
  await prisma.repo.deleteMany({ where: { id } })
  await prisma.githubInstallation.deleteMany({ where: { id } })
  await prisma.user.deleteMany({ where: { id } })
  await prisma.$disconnect()
}
