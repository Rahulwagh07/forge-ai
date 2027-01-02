import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  beginRunnerDrain,
  claimSessionAttempt,
  endSessionAttempt,
  expireQueuedSessions,
  prisma,
  readRunnerDemand,
  recordRunnerReady,
  retireDrainedRunner,
  withAttemptLease,
} from './index.ts'

async function check() {
  const url = new URL(process.env.DATABASE_URL!)
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.pathname, '/forge_dispatch_test')
  assert.equal(await prisma.user.count(), 0, 'Use an empty migrated test database')
  assert.equal((await readRunnerDemand()).workerPressure, -1)
  const hosts = Array.from({ length: 8 }, () => ({
    runnerId: randomUUID(),
    bootId: randomUUID(),
    releaseSha256: 'a'.repeat(64),
  }))
  const users: string[] = []
  const oldest = new Set<string>()
  try {
    for (let i = 0; i < 8; i++) {
      const id = randomUUID()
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
              repos: {
                create: {
                  id,
                  githubRepoId: BigInt(i + 1),
                  fullName: 'test/' + id,
                  defaultBranch: 'main',
                },
              },
            },
          },
        },
      })
      users.push(id)
      oldest.add(id + '-0')
      await prisma.session.createMany({
        data: Array.from({ length: i === 0 ? 16 : 2 }, (_, n) => ({
          id: id + '-' + n,
          userId: id,
          repoId: id,
          prompt: 'dispatch check',
          createdAt: new Date(1000 * i + n),
        })),
      })
    }
    assert.ok((await Promise.all(hosts.map(recordRunnerReady))).every(Boolean))
    const replacement = { ...hosts[0]!, bootId: randomUUID() }
    assert.equal(await recordRunnerReady(replacement), false)
    assert.equal(await recordRunnerReady({ ...hosts[0]!, releaseSha256: 'b'.repeat(64) }), false)
    await prisma.runnerEnrollment.update({
      where: { runnerId_bootId: { runnerId: hosts[0]!.runnerId, bootId: hosts[0]!.bootId } },
      data: { lastReadyAt: new Date(0) },
    })
    assert.equal(await claimSessionAttempt('stale', 30000, hosts[0]!), null)
    assert.ok(await recordRunnerReady(hosts[0]!))
    const race = () =>
      Promise.all(
        [...hosts, ...hosts].map((runner, i) => claimSessionAttempt('race-' + i, 30000, runner)),
      )
    const claims = (await race()).flatMap((row) => (row ? [row.lease] : []))
    assert.equal(claims.length, 8)
    assert.deepEqual(new Set(claims.map((l) => l.sessionId)), oldest)
    assert.equal(new Set(claims.map((l) => l.firecracker?.runnerId)).size, 8)
    const lease = claims[0]!
    const where = { id: lease.attemptId }
    await assert.rejects(
      withAttemptLease(lease, async (tx) => {
        await tx.sessionAttempt.update({ where, data: { status: 'CLEANING' } })
        await tx.$queryRaw`SELECT pg_terminate_backend(pg_backend_pid())`
      }),
      /terminat|connection|57P01/i,
    )
    const recovered = await withAttemptLease(lease, (tx) =>
      tx.sessionAttempt.findUniqueOrThrow({ where }),
    )
    assert.equal(recovered.status, 'RESERVED')
    assert.ok((await race()).every((row) => !row))
    assert.equal(
      await claimSessionAttempt('spare', 30000, {
        runnerId: randomUUID(),
        bootId: randomUUID(),
        releaseSha256: 'a'.repeat(64),
      }),
      null,
    )
    assert.equal(
      await prisma.sessionAttempt.count({
        where: { status: 'RESERVED', sandboxReleaseSha256: 'a'.repeat(64) },
      }),
      8,
    )
    await prisma.sessionAttempt.updateMany({
      where: { id: { in: claims.map((c) => c.attemptId) } },
      data: { status: 'CLEANING' },
    })
    assert.ok((await race()).every((row) => !row))
    assert.ok(await beginRunnerDrain(hosts[0]!))
    assert.equal(await retireDrainedRunner(hosts[0]!), false)
    assert.equal(await recordRunnerReady(replacement), false)
    await Promise.all(claims.map((lease) => endSessionAttempt(lease)))
    assert.equal(await claimSessionAttempt('draining', 30000, hosts[0]!), null)
    assert.ok(await retireDrainedRunner(hosts[0]!))
    assert.equal(await recordRunnerReady(hosts[0]!), false)
    assert.ok(await recordRunnerReady(replacement))
    console.log(
      'Stale, conflicting and draining boots fenced. Replacement admitted after retirement.',
    )

    const next = await prisma.user.update({
      where: { id: users[7]! },
      data: { lastDispatchAt: new Date(0) },
    })
    const first = await claimSessionAttempt('next', 30000, replacement)
    assert(first)
    assert.equal(first.lease.sessionId, next.id + '-1')
    assert(next.lastDispatchAt)
    await prisma.sessionAttempt.update({
      where: { id: first.lease.attemptId },
      data: { status: 'CLEANING' },
    })
    await endSessionAttempt(first.lease)

    const multi = {
      ...replacement,
      runnerId: randomUUID(),
      sandboxSlots: 2,
      instance: { account: '123456789012', region: 'us-east-1', id: 'i-00000000000000001' },
    }
    hosts.push(multi)
    assert.ok(await recordRunnerReady(multi))
    const fresh = await readRunnerDemand(true)
    assert.equal(fresh.workerPressure, 0)
    assert.equal(fresh.freeSlots, 2)
    assert.equal(fresh.eligibleOwners, 7)
    assert.equal(fresh.slotDeficit, 0)

    await prisma.session.updateMany({
      where: { status: 'QUEUED', userId: { in: users } },
      data: { lastActiveAt: new Date(Date.now() - 60_000) },
    })
    assert.equal((await readRunnerDemand()).workerPressure, 0)
    const saturated = await readRunnerDemand(true)
    assert.equal(saturated.workerPressure, 1)
    assert.equal(saturated.slotDeficit, 5)
    const raceForMulti = async () =>
      (
        await Promise.all(
          Array.from({ length: 16 }, (_, index) =>
            claimSessionAttempt('multi-' + index, 30000, multi),
          ),
        )
      ).flatMap((row) => (row ? [row.lease] : []))
    const start = performance.now()
    const starting = await raceForMulti()
    assert.equal(starting.length, 1)
    assert.deepEqual(await raceForMulti(), [])
    await prisma.sessionAttempt.update({
      where: { id: starting[0]!.attemptId },
      data: { status: 'EXECUTING' },
    })
    const second = await raceForMulti()
    assert.equal(second.length, 1)
    assert.notEqual(starting[0]!.sessionId, second[0]!.sessionId)
    const occupied = await readRunnerDemand(true)
    assert.equal(occupied.workerPressure, 0)
    assert.equal(occupied.freeSlots, 0)
    assert.equal(occupied.reservedSlots, 2)
    assert.equal(occupied.activeSandboxes, 1)
    assert.equal(occupied.eligibleOwners, 5)
    assert.equal(occupied.slotDeficit, 5)
    await prisma.sessionAttempt.updateMany({
      where: { id: { in: [...starting, ...second].map((lease) => lease.attemptId) } },
      data: { status: 'CLEANING' },
    })
    assert.deepEqual(await raceForMulti(), [])
    const cleaning = await readRunnerDemand()
    assert.equal(cleaning.freeSlots, 0)
    assert.equal(cleaning.activeSandboxes, 0)
    assert.equal(cleaning.reservedSlots, 2)
    await endSessionAttempt(starting[0]!)
    const reused = await raceForMulti()
    assert.equal(reused.length, 1)
    assert.ok(await beginRunnerDrain(multi))
    assert.equal(await recordRunnerReady({ ...multi, bootId: randomUUID() }), false)
    assert.equal((await readRunnerDemand()).reservedSlots, 2)
    assert.deepEqual(await raceForMulti(), [])
    assert.equal(await retireDrainedRunner(multi), false)
    await prisma.sessionAttempt.update({
      where: { id: reused[0]!.attemptId },
      data: { status: 'CLEANING' },
    })
    await Promise.all([...second, ...reused].map((lease) => endSessionAttempt(lease)))
    assert.ok(await retireDrainedRunner(multi))
    console.log(
      `Sixteen concurrent claimers, two slots, one start, confirmed cleanup and drain: ${Math.round(performance.now() - start)} ms`,
    )

    const rebooted = { ...multi, bootId: randomUUID() }
    assert.ok(await recordRunnerReady(rebooted))
    const live = await claimSessionAttempt('reboot', 30000, rebooted)
    assert(live)
    assert.equal(await recordRunnerReady(multi), false)
    assert.ok(await recordRunnerReady(rebooted))
    const afterReplay = await readRunnerDemand()
    assert.equal(afterReplay.reservedSlots, 1)
    assert.equal(afterReplay.freeSlots, 1)
    const replacementBoot = { ...multi, bootId: randomUUID() }
    assert.ok(await recordRunnerReady(replacementBoot))
    const interrupted = await prisma.session.findUniqueOrThrow({
      where: { id: live.lease.sessionId },
    })
    assert.equal(interrupted.status, 'PAUSED')
    assert.equal((await readRunnerDemand()).reservedSlots, 0)
    assert.ok(await beginRunnerDrain(replacementBoot))
    assert.ok(await retireDrainedRunner(replacementBoot))

    for (const cancelled of [false, true]) {
      const claim = await claimSessionAttempt('stopping', 30000, replacement)
      assert(claim)
      const { attemptId, sessionId } = claim.lease
      if (cancelled)
        await prisma.sessionAttempt.update({
          where: { id: attemptId },
          data: { stopRequestedAt: new Date() },
        })
      await endSessionAttempt(claim.lease, 'unstarted')
      const session = await prisma.session.findUniqueOrThrow({ where: { id: sessionId } })
      assert.equal(session.status, cancelled ? 'AWAITING_INPUT' : 'QUEUED')
      await assert.rejects(endSessionAttempt(claim.lease, 'unstarted'), /no longer current/)
    }

    const rejected = await claimSessionAttempt('rejected', 30000, replacement)
    assert(rejected)
    await prisma.sessionAttempt.update({
      where: { id: rejected.lease.attemptId },
      data: { status: 'CLEANING' },
    })
    await assert.rejects(endSessionAttempt(rejected.lease, 'unstarted'), /no longer current/)
    await endSessionAttempt(rejected.lease, 'runner_capacity')
    const queued = await prisma.session.findUniqueOrThrow({
      where: { id: rejected.lease.sessionId },
    })
    assert.equal(queued.status, 'QUEUED')
    assert(queued.nextEligibleAt.getTime() > Date.now())

    await prisma.session.update({
      where: { id: queued.id },
      data: { lastActiveAt: new Date(Date.now() - 25 * 60 * 60 * 1000) },
    })
    assert.equal(await expireQueuedSessions(), 1)
    const paused = await prisma.session.findUniqueOrThrow({ where: { id: queued.id } })
    assert.equal(paused.status, 'PAUSED')
    assert.match(paused.failureMessage ?? '', /expired/)

    const local = await claimSessionAttempt('local', 30000, undefined, 'docker-test')
    assert(local)
    assert.equal(local.lease.firecracker, undefined)
    assert.equal((await readRunnerDemand()).reservedSlots, 0)
    await endSessionAttempt(local.lease)

    await prisma.githubInstallation.updateMany({
      where: { id: { in: users } },
      data: { revokedAt: new Date() },
    })
    assert.equal(await claimSessionAttempt('revoked', 30000, replacement), null)
    assert.equal((await readRunnerDemand()).slotDeficit, 0)
    console.log('Revoked installations cannot reserve queued work')
    console.log('Eight owners, eight runner bindings, sixteen claimers and one spare passed')
  } finally {
    await prisma.runnerEnrollment.deleteMany({
      where: { runnerId: { in: hosts.map((host) => host.runnerId) } },
    })
    await prisma.sessionAttempt.deleteMany({ where: { session: { userId: { in: users } } } })
    await prisma.session.deleteMany({ where: { userId: { in: users } } })
    await prisma.repo.deleteMany({ where: { id: { in: users } } })
    await prisma.githubInstallation.deleteMany({ where: { id: { in: users } } })
    await prisma.user.deleteMany({ where: { id: { in: users } } })
  }
}
check()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
