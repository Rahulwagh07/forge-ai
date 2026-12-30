import assert from 'node:assert/strict'
import { createPrivateKey, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { RunnerConnection, guestResources, type FirecrackerBinding } from '@repo/sandbox'

const socket = process.env.FORGE_WORKER_API_SOCKET!
const binding: FirecrackerBinding = JSON.parse(process.env.FORGE_WORKER_API_BINDING!)
const digest: number[] = JSON.parse(process.env.FORGE_WORKER_API_RELEASE!)
const key = (seed: number) =>
  createPrivateKey({
    key: Buffer.concat([
      Buffer.from('302e020100300506032b657004220420', 'hex'),
      Buffer.alloc(32, seed),
    ]),
    format: 'der',
    type: 'pkcs8',
  })
const connection = new RunnerConnection(socket, key(7))
const client = connection.forAttempt(binding)
const stale = connection.forAttempt({
  ...binding,
  generation: binding.generation + 1,
})
const unauthorized = new RunnerConnection(socket, key(9)).forAttempt(binding)
const restore = process.env.FORGE_TEST_SNAPSHOT === 'true'
const resources = restore
  ? guestResources
  : { vcpus: 1, memory_mib: 128, workspace_bytes: 16 * 1024 * 1024 }

const enrollment = await connection.enrollment()
assert.deepEqual(enrollment.host, binding.host)
assert.deepEqual(enrollment.release_sha256, digest)
assert.equal(enrollment.sandboxSlots, restore ? 2 : 0)

const initialExpiry = Date.now() + 6500
await client.create(randomUUID(), digest, resources, initialExpiry)
const renewalId = randomUUID()
const renewalExpiry = Date.now() + 16_000
await assert.rejects(stale.renew(randomUUID(), 1, renewalExpiry), /HTTP 409/)
await client.renew(renewalId, 2, renewalExpiry)
await client.renew(renewalId, 2, renewalExpiry)
await assert.rejects(client.renew(randomUUID(), 1, renewalExpiry), /HTTP 409/)
await assert.rejects(client.renew(renewalId, 2, renewalExpiry + 1000), /HTTP 409/)

if (restore) {
  const peer = connection.forAttempt({
    ...binding,
    attempt_id: randomUUID(),
    reservation_id: randomUUID(),
  })
  const admission = () => connection.admission(binding.host, digest)
  assert.equal((await admission()).active_attempts, 1)
  await peer.create(randomUUID(), digest, resources, renewalExpiry)
  await assert.rejects(admission(), /HTTP 429/)
  await peer.destroy(randomUUID())
  assert.equal((await admission()).active_attempts, 1)
}

await assert.rejects(client.drain(key(7)), /HTTP 403/)
const drainId = randomUUID()
assert.equal((await client.drain(key(8), drainId)).active_attempts, 1)
await client.renew(randomUUID(), 3, renewalExpiry + 1000)
const newcomer = connection.forAttempt({
  ...binding,
  attempt_id: randomUUID(),
  reservation_id: randomUUID(),
})
await assert.rejects(newcomer.create(randomUUID(), digest, resources), /HTTP 503/)
await assert.rejects(unauthorized.upload('unauthorized', Buffer.from('no')), /HTTP 403/)
await assert.rejects(stale.upload('stale', Buffer.from('no')), /HTTP 409/)

const payload = Buffer.from(Array.from({ length: 40_000 }, (_, i) => i % 251))
const uploadId = randomUUID()
await client.upload('input', payload, uploadId)
await assert.rejects(client.upload('input', Buffer.from('replayed'), uploadId), /HTTP 409/)
assert.deepEqual(await client.download('input'), payload)

const sh = (command: string) => ['/bin/sh', '-c', command]
const stdout: string[] = []
const { promise: early, resolve: markEarly } = Promise.withResolvers<void>()
const stream = client.execute(sh('printf early; sleep 1; printf err >&2; printf late'), {
  timeoutMs: 5000,
  onOutput(channel, data) {
    if (channel === 'stdout') stdout.push(data.toString())
    if (stdout.join('') === 'early') markEarly()
  },
})
await Promise.race([
  early,
  stream.then(() => {
    throw new Error('command finished before its early output')
  }),
])
const exit = await stream
assert.equal(exit.code, 0)
assert.equal(exit.stdout.toString(), 'earlylate')
assert.equal(exit.stderr.toString(), 'err')

const operationId = randomUUID()
const { promise: ready, resolve: markReady } = Promise.withResolvers<void>()
const running = client.execute(sh('printf ready; sleep 10'), {
  operationId,
  timeoutMs: 12_000,
  onOutput() {
    markReady()
  },
})
await Promise.race([
  ready,
  running.then(() => {
    throw new Error('command finished before cancellation')
  }),
])
await client.cancel(operationId)
assert.equal((await running).outcome, 'cancelled')
await sleep(Math.max(0, initialExpiry + 250 - Date.now()))
assert.equal(
  (await client.execute(sh('printf renewed'), { timeoutMs: 2000 })).stdout.toString(),
  'renewed',
)
await client.shutdown()
await assert.rejects(client.download('input'), /HTTP 409/)
await client.destroy(randomUUID())
assert.deepEqual(await client.drain(key(8), drainId), {
  host: binding.host,
  active_attempts: 0,
  cleaning_attempts: 0,
})
