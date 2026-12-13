import { createPrivateKey, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { FirecrackerClient } from '@repo/sandbox'
import { test, expect } from '@playwright/test'

const resources = { vcpus: 1, memory_mib: 256, workspace_bytes: 128 * 1024 ** 2 }
function runner(path: string) {
  const config = JSON.parse(readFileSync(path, 'utf8'))
  const host = { runner_id: config.runnerId, boot_id: config.bootId }
  const binding = { host, attempt_id: randomUUID(), reservation_id: randomUUID(), generation: 1 }
  const key = createPrivateKey(readFileSync(config.keyFile))
  const client = new FirecrackerClient(config.socket, key, binding)
  const createId = randomUUID()
  const release = [...Buffer.from(config.releaseSha256, 'hex')]
  const create = () => client.create(createId, release, resources, Date.now() + 60000)
  const destroy = () => client.destroy(binding.attempt_id)
  return { host, binding, key, client, create, destroy, release, socket: config.socket }
}
test('two Firecracker runners isolate guest state and reject stale ownership', async () => {
  const first = process.env.FORGE_FIRECRACKER_CONFIG
  const second = process.env.FORGE_SECOND_TEST_RUNNER
  test.skip(
    !first || !second || process.env.SANDBOX_PROVIDER !== 'firecracker',
    'Requires two dedicated idle test runners',
  )
  const a = runner(first!),
    b = runner(second!)
  expect(a.host.runner_id).not.toBe(b.host.runner_id)
  expect(a.host.boot_id).not.toBe(b.host.boot_id)
  const runners = [a, b]
  await test.step('require the enrolled image before reserving capacity', async () => {
    for (const r of runners) {
      expect((await r.client.admission(r.host, r.release)).active_attempts).toBe(0)
      await expect(
        r.client.admission(
          r.host,
          Array.from({ length: 32 }, () => 0),
        ),
      ).rejects.toThrow(/HTTP 409/)
    }
  })
  try {
    await test.step('boot concurrent real guests and replay identical creation requests', async () => {
      const boot = await Promise.allSettled(runners.map((r) => r.create()))
      for (const item of boot) if (item.status === 'rejected') throw item.reason
      await Promise.all(runners.map((r) => r.create()))
      for (const r of runners)
        await expect(r.client.admission(r.host, r.release)).rejects.toThrow(/HTTP 429/)
    })
    await test.step('check independent files and absence of private network routes', async () => {
      const file = 'isolation.txt'
      await Promise.all(
        runners.map((r) => r.client.upload(file, Buffer.from(r.binding.attempt_id))),
      )
      for (const r of runners) {
        expect((await r.client.download(file)).toString()).toBe(r.binding.attempt_id)
        const result = await r.client.execute(['/bin/busybox', 'cat', '/proc/net/route'], {
          timeoutMs: 3000,
        })
        expect(result.code).toBe(0)
        expect(result.stdout.toString().trim().split('\n')).toHaveLength(1)
      }
    })
    await test.step('reject the peer key, wrong boot and stale generation', async () => {
      await expect(new FirecrackerClient(b.socket, a.key, b.binding).inspect()).rejects.toThrow(
        /HTTP 40[13]/,
      )
      await expect(
        new FirecrackerClient(b.socket, b.key, { ...b.binding, host: a.host }).inspect(),
      ).rejects.toThrow(/HTTP 409/)
      await expect(
        new FirecrackerClient(a.socket, a.key, { ...a.binding, generation: 2 }).download(
          'isolation.txt',
        ),
      ).rejects.toThrow(/HTTP 40[139]/)
    })
  } finally {
    await test.step('destroy both guests and verify the final binding on each host', async () => {
      await Promise.all(runners.map((r) => r.destroy()))
      for (const r of runners) expect((await r.client.inspect()).state).toBe('ended')
    })
  }
  await test.step('old create requests cannot restart a destroyed guest', async () => {
    for (const r of runners) await expect(r.create()).rejects.toThrow()
  })
  const drainKey = process.env.FORGE_SECOND_TEST_DRAIN_KEY
  if (drainKey)
    await test.step('drain the disposable peer and reject new admission', async () => {
      const drained = await b.client.drain(createPrivateKey(readFileSync(drainKey)))
      expect(drained.active_attempts + drained.cleaning_attempts).toBe(0)
      await expect(b.client.admission(b.host, b.release)).rejects.toThrow(/HTTP 503/)
    })
})
