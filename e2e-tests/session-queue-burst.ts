import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Agent, request } from 'node:http'
import { performance } from 'node:perf_hooks'
import { encode } from 'next-auth/jwt'
import { prisma } from '../packages/db/index.ts'

const requestCount = 1_000
const connectionCount = Number(process.env.FORGE_QUEUE_TEST_CONNECTIONS ?? requestCount)
assert(Number.isInteger(connectionCount) && connectionCount > 0 && connectionCount <= requestCount)
const agent = new Agent({ keepAlive: true, maxSockets: connectionCount })
const perOwner = 16
const cookieName = 'authjs.session-token'
const secret = 'forge-queue-burst-test-fixture-secret'
const database = new URL(process.env.DATABASE_URL ?? '')
const base = new URL(process.env.FORGE_QUEUE_TEST_URL ?? 'http://localhost:55441')
assert.equal(database.hostname, '127.0.0.1')
assert.equal(database.pathname, '/forge_dispatch_test')
assert.equal(base.protocol, 'http:')
assert.equal(base.hostname, 'localhost')
assert.equal(base.username, '')
assert.equal(base.password, '')
assert.equal(process.env.NEXTAUTH_SECRET, secret)

const owners: { id: string; cookie: string }[] = []
const endpoint = new URL('/api/sessions', base)

function submit(owner: (typeof owners)[number], key: string, prompt = 'Queue burst fixture') {
  const body = JSON.stringify({ repoId: owner.id, prompt, mode: 'ASK' })
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(
      endpoint,
      {
        agent,
        family: 4,
        method: 'POST',
        headers: {
          'content-length': Buffer.byteLength(body),
          'content-type': 'application/json',
          cookie: owner.cookie,
          'idempotency-key': key,
        },
        signal: AbortSignal.timeout(120_000),
      },
      (response) => {
        let content = ''
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => {
          content += chunk
        })
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: content }))
        response.on('error', reject)
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

try {
  assert.equal(await prisma.user.count(), 0, 'Use an empty, migrated fixture database')
  for (let index = 0; index < Math.ceil(requestCount / perOwner); index++) {
    const id = randomUUID()
    const email = id + '@example.invalid'
    const token = await encode({
      token: { sub: id, dbUserId: id, googleId: id, name: 'Queue Fixture', email },
      secret,
      salt: cookieName,
    })
    await prisma.user.create({
      data: {
        id,
        email,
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
                githubRepoId: BigInt(index + 1),
                fullName: 'fixture/' + id,
                defaultBranch: 'main',
              },
            },
          },
        },
      },
    })
    owners.push({ id, cookie: cookieName + '=' + token })
  }

  const owner = owners[0]!
  const warm = await submit(owner, 'warm-up')
  assert.equal(warm.status, 201, warm.body)
  const warmSession = JSON.parse(warm.body) as { sessionId: string }
  await prisma.session.delete({ where: { id: warmSession.sessionId } })

  const start = performance.now()
  const outcomes = await Promise.allSettled(
    Array.from({ length: requestCount }, async (_, index) => {
      const response = await submit(owners[Math.floor(index / perOwner)]!, 'burst-' + index)
      return { status: response.status, elapsed: performance.now() - start }
    }),
  )
  const statuses: Record<string, number> = {}
  const durations: number[] = []
  for (const result of outcomes) {
    const key =
      result.status === 'fulfilled' ? result.value.status : String(result.reason.code ?? 'failed')
    statuses[key] = (statuses[key] ?? 0) + 1
    if (result.status === 'fulfilled') durations.push(result.value.elapsed)
  }
  durations.sort((left, right) => left - right)
  const percentile = (p: number) => Math.round(durations[Math.ceil(durations.length * p) - 1]!)
  console.log(
    JSON.stringify({
      requestCount,
      connectionCount,
      statuses,
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      p99Ms: percentile(0.99),
      totalMs: Math.round(performance.now() - start),
    }),
  )
  assert.equal(statuses[201], requestCount)
  assert.equal(await prisma.session.count({ where: { status: 'QUEUED' } }), requestCount)
  assert.equal(
    await prisma.sessionEvent.count({ where: { kind: 'queued', sequence: 1n } }),
    requestCount,
  )
  assert.equal((await submit(owner, 'owner-full')).status, 429)
  const replay = await submit(owner, 'burst-0')
  assert.equal(replay.status, 200)
  const created = JSON.parse(replay.body) as { sessionId: string }
  assert.equal((await submit(owner, 'burst-0', 'Different prompt')).status, 409)
  const stop = await fetch(new URL('/api/sessions/' + created.sessionId + '/stop', base), {
    method: 'POST',
    headers: { cookie: owner.cookie },
  })
  assert.equal(stop.status, 200)
  assert.equal(await prisma.session.count({ where: { status: 'QUEUED' } }), requestCount - 1)
  const race = async (user: typeof owner) => {
    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, i) => submit(user, 'last-slot-' + i)),
    )
    assert.equal(responses.filter(({ status }) => status === 201).length, 1)
    assert.equal(responses.filter(({ status }) => status === 429).length, 5)
  }
  const retries = await Promise.all(Array.from({ length: 8 }, () => submit(owner, 'repeated-key')))
  assert.equal(retries.filter(({ status }) => status === 201).length, 1)
  assert.equal(retries.filter(({ status }) => status === 200).length, 7)
  const ids = retries.map(({ body }) => JSON.parse(body).sessionId as string)
  assert.equal(new Set(ids).size, 1)
  await prisma.session.delete({ where: { id: ids[0]! } })

  await race(owner)
  const filler = owners[1]!
  await prisma.session.createMany({
    data: Array.from({ length: 2_000 - requestCount - 1 }, () => ({
      userId: filler.id,
      repoId: filler.id,
      prompt: 'Global queue limit fixture',
    })),
  })
  const lastOwner = owners.at(-1)!
  await race(lastOwner)
  assert.equal((await submit(lastOwner, 'global-full')).status, 429)
  assert.equal(await prisma.session.count({ where: { status: 'QUEUED' } }), 2_000)
} finally {
  agent.destroy()
  const ids = owners.map((owner) => owner.id)
  await prisma.session.deleteMany({ where: { userId: { in: ids } } })
  await prisma.repo.deleteMany({ where: { id: { in: ids } } })
  await prisma.githubInstallation.deleteMany({ where: { id: { in: ids } } })
  await prisma.user.deleteMany({ where: { id: { in: ids } } })
  await prisma.$disconnect()
}
