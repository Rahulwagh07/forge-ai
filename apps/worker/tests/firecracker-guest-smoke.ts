import assert from 'node:assert/strict'
import { createPrivateKey, randomUUID } from 'node:crypto'
import { FirecrackerClient, type FirecrackerBinding } from '../src/sandbox/firecracker-client.ts'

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
const client = new FirecrackerClient(socket, key(7), binding)
const stale = new FirecrackerClient(socket, key(7), {
  ...binding,
  generation: binding.generation + 1,
})
const unauthorized = new FirecrackerClient(socket, key(9), binding)
const resources = { vcpus: 1, memory_mib: 128, workspace_bytes: 16 * 1024 * 1024 }

await client.create(randomUUID(), digest, resources)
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
await client.shutdown()
await assert.rejects(client.download('input'), /HTTP 409/)
await client.destroy(randomUUID())
