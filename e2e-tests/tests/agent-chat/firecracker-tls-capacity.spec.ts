import { createPrivateKey, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { FirecrackerClient, RunnerConnection, type RunnerTlsEndpoint } from '@repo/sandbox'
import { expect, test } from '@playwright/test'

const SLOTS_PER_RUNNER = 4
const file = 'runner-capacity.txt'
const resources = { vcpus: 1, memory_mib: 256, workspace_bytes: 128 * 1024 ** 2 }

function runner(path: string) {
  const config = JSON.parse(readFileSync(path, 'utf8')) as {
    runnerId: string
    bootId: string
    releaseSha256: string
    keyFile: string
    tls: { url: string; caFile: string; certFile: string; keyFile: string }
  }
  const read = (file: string) => readFileSync(file, 'utf8')
  const tls: RunnerTlsEndpoint = {
    url: new URL(config.tls.url),
    ca: read(config.tls.caFile),
    cert: read(config.tls.certFile),
    key: read(config.tls.keyFile),
  }
  const signingKey = createPrivateKey(read(config.keyFile))
  const host = { runner_id: config.runnerId, boot_id: config.bootId }
  const release = [...Buffer.from(config.releaseSha256, 'hex')]
  return {
    tls,
    signingKey,
    host,
    release,
    admission: () => new RunnerConnection(tls, signingKey).admission(host, release),
    reserve() {
      const id = randomUUID()
      const client = new FirecrackerClient(tls, signingKey, {
        host,
        attempt_id: id,
        reservation_id: randomUUID(),
        generation: 1,
      })
      const createId = randomUUID()
      return {
        id,
        client,
        create: () => client.create(createId, release, resources, Date.now() + 25000),
        destroy: () => client.destroy(id),
      }
    },
  }
}

test('two mutually authenticated Firecracker runners sustain eight live guests', async (_fixtures, testInfo) => {
  const primary = process.env.FORGE_FIRECRACKER_CONFIG
  const peer = process.env.FORGE_SECOND_TEST_RUNNER
  const rogueCert = process.env.FORGE_UNTRUSTED_TLS_CERT
  const rogueKey = process.env.FORGE_UNTRUSTED_TLS_KEY
  test.skip(
    !primary || !peer || !rogueCert || !rogueKey || process.env.FORGE_TEST_TLS_CAPACITY !== '1',
    'Requires two dedicated TLS runners configured with four slots each and an untrusted client certificate',
  )
  const runners = [runner(primary!), runner(peer!)]
  const [first, second] = runners as [ReturnType<typeof runner>, ReturnType<typeof runner>]
  expect(first.host.runner_id).not.toBe(second.host.runner_id)
  const groups = runners.map((host) =>
    Array.from({ length: SLOTS_PER_RUNNER }, () => host.reserve()),
  )
  const guests = groups.flat()
  const started: typeof guests = []
  try {
    await test.step('verify both boot identities and reject untrusted transport credentials', async () => {
      for (const host of runners) expect((await host.admission()).active_attempts).toBe(0)
      const untrusted = {
        ...first.tls,
        cert: readFileSync(rogueCert!, 'utf8'),
        key: readFileSync(rogueKey!, 'utf8'),
      }
      await expect(
        new RunnerConnection(untrusted, first.signingKey).admission(first.host, first.release),
      ).rejects.toThrow(/certificate|TLS|socket hang up/i)
      await expect(
        new RunnerConnection(first.tls, second.signingKey).admission(first.host, first.release),
      ).rejects.toThrow(/HTTP 40[13]/)
      await expect(
        new RunnerConnection(first.tls, first.signingKey).admission(second.host, first.release),
      ).rejects.toThrow(/HTTP 409/)
    })
    await test.step('boot four real VMs per runner and check the fleet is full', async () => {
      const start = performance.now()
      const results = await Promise.allSettled(
        guests.map((guest) => {
          started.push(guest)
          return guest.create()
        }),
      )
      for (const result of results) if (result.status === 'rejected') throw result.reason
      testInfo.annotations.push({
        type: 'boot wall time',
        description: Math.round(performance.now() - start) + ' ms',
      })
      for (const [i, host] of runners.entries()) {
        expect(
          await Promise.all(
            groups[i]!.map((guest) => guest.client.inspect().then((status) => status.state)),
          ),
        ).toEqual(Array.from({ length: SLOTS_PER_RUNNER }, () => 'booting'))
        await expect(host.admission()).rejects.toThrow(/HTTP 429/)
      }
    })
    await test.step('verify independent workspaces and real command execution across all eight guests', async () => {
      await Promise.all(
        guests.map(async (guest) => {
          await guest.client.upload(file, Buffer.from(guest.id))
          const result = await guest.client.execute(['/bin/busybox', 'cat', file], {
            timeoutMs: 3000,
          })
          expect(result.code).toBe(0)
          expect(result.stdout.toString()).toBe(guest.id)
        }),
      )
    })
  } finally {
    await test.step('destroy all test guests and verify every reservation ended', async () => {
      const results = await Promise.allSettled(started.map((guest) => guest.destroy()))
      for (const result of results) if (result.status === 'rejected') throw result.reason
      for (const guest of started) expect((await guest.client.inspect()).state).toBe('ended')
    })
  }
  await test.step('verify both runners admit work after cleanup', async () => {
    for (const host of runners) expect((await host.admission()).active_attempts).toBe(0)
  })
})
