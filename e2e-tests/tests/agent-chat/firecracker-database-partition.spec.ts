import { createPrivateKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { FirecrackerClient } from '@repo/sandbox'
import { prisma, withAttemptLease, AttemptLeaseLostError } from '../../../packages/db/index.ts'
import { test, expect } from '../../fixtures.ts'
import { PROMPT_PREFIX } from '../../helpers/env.ts'
import { createSessionViaHome, expectForgeWaiting } from '../../helpers/ui.ts'
import { databaseLink } from '../../helpers/runner-link.ts'
import { createWorkerController } from '../../helpers/worker.ts'

test('the watchdog stops a guest when PostgreSQL becomes unreachable', async ({
  page,
  runId,
  modelFixtures,
}, testInfo) => {
  const configPath = process.env.FORGE_FIRECRACKER_CONFIG
  test.skip(
    process.env.FORGE_TEST_DB_PARTITION !== '1' ||
      process.env.SANDBOX_PROVIDER !== 'firecracker' ||
      !configPath,
    'Requires a dedicated Firecracker runner and loopback test database',
  )
  const upstream = new URL(process.env.DATABASE_URL!)
  expect(upstream.pathname).toBe('/forge_firecracker_test')
  const config = JSON.parse(readFileSync(configPath!, 'utf8')) as {
    runnerId: string
    bootId: string
    keyFile: string
    socket: string
  }
  const file = 'docs/database-partition.txt'
  const path = '/workspace/repo/' + file
  const content = 'durable checkpoint ' + runId
  const before = await modelFixtures([
    { text: 'Saving the checkpoint.', tool: { name: 'writeFile', input: { path, content } } },
    {
      text: 'Waiting for the test partition.',
      afterTextDelayMs: 180000,
      tool: { name: 'finishSession', input: { reason: 'Unexpected completion.' } },
    },
  ])
  const after = await modelFixtures([
    { text: 'Reading the restored file.', tool: { name: 'readFile', input: { path } } },
    { text: 'Recovery finished.', tool: { name: 'finishSession', input: { reason: 'Restored.' } } },
  ])
  const link = await databaseLink(upstream)
  const worker = createWorkerController(configPath, link.url)
  const replacement = createWorkerController(configPath)
  let sessionId = ''
  const attempts = () =>
    prisma.sessionAttempt.findMany({ where: { sessionId }, orderBy: { generation: 'asc' } })
  let original: Awaited<ReturnType<typeof attempts>>[number]
  let client: FirecrackerClient
  let unavailableMs = 0

  try {
    await test.step('save a checkpoint and verify the original guest is live', async () => {
      await worker.start(before.url)
      await createSessionViaHome(page, {
        mode: 'AGENT',
        prompt: PROMPT_PREFIX + ' ' + runId + ' Save the note before the database partition.',
      })
      sessionId = new URL(page.url()).pathname.split('/').pop()!
      await expect.poll(() => before.requests).toBe(2)
      original = (await attempts())[0]!
      expect(original.sandboxRunnerId).toBe(config.runnerId)
      client = new FirecrackerClient(
        config.socket,
        createPrivateKey(readFileSync(config.keyFile)),
        {
          host: { runner_id: config.runnerId, boot_id: config.bootId },
          attempt_id: original.id,
          reservation_id: original.sandboxReservationId!,
          generation: original.generation,
        },
      )
      expect((await client.download(file)).toString()).toBe(content)
      expect(
        await prisma.workspaceCheckpoint.count({
          where: { attemptId: original.id, status: 'READY' },
        }),
      ).toBe(1)
    })
    await test.step('drop worker database traffic and wait for local execution expiry', async () => {
      const start = Date.now()
      link.disconnect()
      await expect
        .poll(
          async () => {
            try {
              await client.download(file)
              return false
            } catch {
              return true
            }
          },
          { timeout: 40000, intervals: [750] },
        )
        .toBe(true)
      unavailableMs = Date.now() - start
      expect(before.completedRequests).toBe(1)
      expect((await attempts()).map((row) => row.status)).toEqual(['EXECUTING'])
      expect((await client.inspect()).state).not.toBe('ended')
    })
    await test.step('heal the database link and wait for cleanup to be confirmed', async () => {
      link.heal()
      await worker.stop()
      await replacement.start(after.url)
      await expect
        .poll(async () => (await attempts())[0]?.status, { timeout: 145000, intervals: [1500] })
        .toBe('ENDED')
      expect((await client.inspect()).state).toBe('ended')
      expect(after.requests).toBe(0)
    })
    await test.step('resume in a fresh VM and reject a write using the old lease', async () => {
      await page.reload()
      const main = page.getByRole('main')
      await main.getByRole('textbox').fill('Read the recovered note.')
      await main.getByRole('button', { name: 'Send', exact: true }).click()
      await expect.poll(() => after.completedRequests).toBe(2)
      await expectForgeWaiting(page, 'AGENT')
      const [, next] = await attempts()
      expect(next?.id).not.toBe(original.id)
      expect(next?.generation).toBe(original.generation + 1)
      const reads = await prisma.sessionStep.findMany({ where: { sessionId, type: 'TOOL_RESULT' } })
      expect(
        reads.some((row) => {
          const result = row.content as { toolName?: string; output?: string; isError?: boolean }
          return (
            result.toolName === 'readFile' && !result.isError && result.output?.includes(content)
          )
        }),
      ).toBe(true)
      await expect(
        withAttemptLease(
          {
            sessionId,
            attemptId: original.id,
            generation: original.generation,
            workerId: original.workerId,
          },
          (tx) => tx.session.update({ where: { id: sessionId }, data: { status: 'FAILED' } }),
        ),
      ).rejects.toThrow(AttemptLeaseLostError)
      await expect.poll(async () => (await attempts())[1]?.status).toBe('ENDED')
      await testInfo.attach('database-partition.json', {
        contentType: 'application/json',
        body: JSON.stringify({ unavailableMs }),
      })
    })
  } finally {
    link.heal()
    await Promise.allSettled([worker.stop(), replacement.stop()])
    await link.close()
    await prisma.$disconnect()
  }
})
