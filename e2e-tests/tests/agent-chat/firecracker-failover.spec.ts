import { createPrivateKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { FirecrackerClient } from '@repo/sandbox'
import { prisma } from '../../../packages/db/index.ts'
import { test, expect } from '../../fixtures.ts'
import { PROMPT_PREFIX } from '../../helpers/env.ts'
import { runnerLink } from '../../helpers/runner-link.ts'
import { createSessionViaHome, expectForgeWaiting } from '../../helpers/ui.ts'
import { createWorkerController } from '../../helpers/worker.ts'

function readRunner(path: string) {
  return JSON.parse(readFileSync(path, 'utf8')) as {
    socket: string
    runnerId: string
    bootId: string
    keyFile: string
  }
}

test('a partition holds ownership until cleanup and allows a fresh runner to restore', async ({
  page,
  modelFixtures,
  runId,
}, testInfo) => {
  const primaryPath = process.env.FORGE_FIRECRACKER_CONFIG
  const peerPath = process.env.FORGE_SECOND_TEST_RUNNER
  const drainKeyPath = process.env.FORGE_PRIMARY_TEST_DRAIN_KEY
  test.skip(
    !primaryPath || !peerPath || !drainKeyPath || process.env.SANDBOX_PROVIDER !== 'firecracker',
    'Requires two dedicated Firecracker runners, shared checkpoints, and a primary drain key',
  )
  const primary = readRunner(primaryPath!)
  const peer = readRunner(peerPath!)
  expect(primary.runnerId).not.toBe(peer.runnerId)
  expect(primary.bootId).not.toBe(peer.bootId)
  const file = 'docs/failover.txt'
  const guestFile = '/workspace/repo/' + file
  const marker = 'saved-before-partition-' + runId
  const primaryModel = await modelFixtures([
    {
      text: 'Saving a note.',
      tool: { name: 'writeFile', input: { path: guestFile, content: marker } },
    },
    {
      text: 'Holding the first guest open.',
      afterTextDelayMs: 180000,
      tool: { name: 'finishSession', input: { reason: 'Unexpected completion.' } },
    },
  ])
  const peerModel = await modelFixtures([
    { text: 'Reading the restored note.', tool: { name: 'readFile', input: { path: guestFile } } },
    {
      text: 'Recovery verified.',
      tool: { name: 'finishSession', input: { reason: 'Read completed.' } },
    },
  ])
  const link = await runnerLink(primary)
  const workerA = createWorkerController(link.configPath)
  const workerB = createWorkerController(peerPath)
  let sessionId = ''
  let partitionAt = 0
  let guestStoppedMs = 0
  let original: Awaited<ReturnType<typeof attempts>>[number]
  let direct: FirecrackerClient

  function attempts() {
    return prisma.sessionAttempt.findMany({ where: { sessionId }, orderBy: { generation: 'asc' } })
  }

  try {
    await test.step('save a checkpoint on the primary Firecracker runner', async () => {
      await workerA.start(primaryModel.url)
      await createSessionViaHome(page, {
        mode: 'AGENT',
        prompt: PROMPT_PREFIX + ' ' + runId + ' Save a failover note.',
      })
      sessionId = new URL(page.url()).pathname.split('/').pop()!
      await expect.poll(() => primaryModel.requests).toBe(2)
      const [attempt] = await attempts()
      expect(attempt?.sandboxRunnerId).toBe(primary.runnerId)
      expect(attempt?.sandboxReservationId).toBeTruthy()
      original = attempt!
      direct = new FirecrackerClient(
        primary.socket,
        createPrivateKey(readFileSync(primary.keyFile)),
        {
          host: { runner_id: primary.runnerId, boot_id: primary.bootId },
          attempt_id: original.id,
          reservation_id: original.sandboxReservationId!,
          generation: original.generation,
        },
      )
      expect((await direct.download(file)).toString()).toBe(marker)
      expect(
        await prisma.workspaceCheckpoint.count({
          where: { attemptId: original.id, status: 'READY' },
        }),
      ).toBe(1)
    })

    await test.step('cut the TCP link and verify the disconnected guest loses execution', async () => {
      partitionAt = Date.now()
      link.disconnect()
      await workerB.start(peerModel.url)
      await expect
        .poll(
          async () => {
            try {
              await direct.download(file)
              return false
            } catch {
              return true
            }
          },
          { timeout: 35000, intervals: [1000] },
        )
        .toBe(true)
      guestStoppedMs = Date.now() - partitionAt
      expect((await attempts())[0]?.status).not.toBe('ENDED')
      expect(primaryModel.completedRequests).toBe(1)
    })

    await test.step('keep the old reservation charged while runnable work waits', async () => {
      await expect
        .poll(
          async () => {
            const response = await page.request.get('/api/sessions?q=' + encodeURIComponent(runId))
            return (await response.json()).sessions[0]?.status
          },
          { timeout: 25000 },
        )
        .toBe('AWAITING_INPUT')
      const queued = await page.request.post('/api/sessions/' + sessionId + '/messages', {
        data: { message: 'Read the saved note.' },
      })
      expect(queued.ok()).toBe(true)
      await expect.poll(async () => (await attempts())[0]?.status).toBe('CLEANING')
      expect(await attempts()).toHaveLength(1)
      expect(peerModel.requests).toBe(0)
    })

    await test.step('restore connectivity and resume from the checkpoint on the peer', async () => {
      const drainKey = createPrivateKey(readFileSync(drainKeyPath!))
      await direct.drain(drainKey)
      link.heal()
      await expect.poll(async () => (await attempts())[0]?.status, { timeout: 45000 }).toBe('ENDED')
      expect((await direct.inspect()).state).toBe('ended')
      await expect.poll(async () => (await attempts()).length, { timeout: 30000 }).toBe(2)
      const [, next] = await attempts()
      expect(next?.createdAt.getTime()).toBeGreaterThanOrEqual(
        (await attempts())[0]!.endedAt!.getTime(),
      )
      expect(next?.sandboxRunnerId).toBe(peer.runnerId)
      expect(next?.sandboxBootId).toBe(peer.bootId)
      expect(next?.generation).toBe(original.generation + 1)
      await expect.poll(() => peerModel.completedRequests).toBe(2)
      await expectForgeWaiting(page, 'AGENT')
      const reads = await prisma.sessionStep.findMany({ where: { sessionId, type: 'TOOL_RESULT' } })
      expect(
        reads.some((row) => {
          const result = row.content as { toolName?: string; output?: string; isError?: boolean }
          return (
            result.toolName === 'readFile' && !result.isError && result.output?.includes(marker)
          )
        }),
      ).toBe(true)
      await expect.poll(async () => (await attempts())[1]?.status).toBe('ENDED')
      await testInfo.attach('firecracker-failover.json', {
        contentType: 'application/json',
        body: JSON.stringify({ guestStoppedMs }),
      })
    })
  } finally {
    link.heal()
    await Promise.allSettled([workerA.stop(), workerB.stop()])
    await link.close()
    await prisma.$disconnect()
  }
})
