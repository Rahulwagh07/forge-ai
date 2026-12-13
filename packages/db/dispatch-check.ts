import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  beginRunnerDrain,
  claimSessionAttempt,
  endSessionAttempt,
  prisma,
  recordRunnerReady,
  retireDrainedRunner,
} from './index.ts'

async function check() {
  const url = new URL(process.env.DATABASE_URL!)
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.pathname, '/forge_dispatch_test')
  assert.equal(await prisma.user.count(), 0, 'Use an empty migrated test database')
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
    await Promise.all(claims.map(endSessionAttempt))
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
    await prisma.githubInstallation.updateMany({
      where: { id: { in: users } },
      data: { revokedAt: new Date() },
    })
    assert.equal(await claimSessionAttempt('revoked', 30000, replacement), null)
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
