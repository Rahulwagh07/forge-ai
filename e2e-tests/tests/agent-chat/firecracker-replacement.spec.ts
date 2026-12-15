import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { prisma } from '../../../packages/db/index.ts'
import { test, expect } from '../../fixtures.ts'
import { PROMPT_PREFIX } from '../../helpers/env.ts'
import { createSessionViaHome, expectForgeWaiting } from '../../helpers/ui.ts'
import { createWorkerController } from '../../helpers/worker.ts'

const command = promisify(execFile)
const workerDirectory = fileURLToPath(new URL('../../../apps/worker/', import.meta.url))

test('a replacement boot takes over a runner only after drain and verified cleanup', async ({
  page,
  worker,
  modelFixtures,
  runId,
}) => {
  const primaryPath = process.env.FORGE_FIRECRACKER_CONFIG
  const replacementPath = process.env.FORGE_REPLACEMENT_TEST_RUNNER
  const drainKey = process.env.FORGE_PRIMARY_TEST_DRAIN_KEY
  test.skip(
    !primaryPath || !replacementPath || !drainKey || process.env.SANDBOX_PROVIDER !== 'firecracker',
    'Requires dedicated Firecracker boots sharing one runner identity',
  )
  const identity = (path: string) => {
    const { runnerId, bootId } = JSON.parse(readFileSync(path, 'utf8')) as {
      runnerId: string
      bootId: string
    }
    return { runnerId, bootId }
  }
  const primary = identity(primaryPath!)
  const replacement = identity(replacementPath!)
  expect(primary.runnerId).toBe(replacement.runnerId)
  expect(primary.bootId).not.toBe(replacement.bootId)
  const file = '/workspace/repo/docs/replace.txt'
  const text = 'Saved by boot ' + runId
  const initial = await modelFixtures([
    { text: 'Saving a note.', tool: { name: 'writeFile', input: { path: file, content: text } } },
    {
      text: 'Holding the original boot open.',
      afterTextDelayMs: 60000,
      tool: { name: 'finishSession', input: { reason: 'Should be interrupted.' } },
    },
  ])
  const recovered = await modelFixtures([
    { text: 'Reading the saved note.', tool: { name: 'readFile', input: { path: file } } },
    {
      text: 'Read complete.',
      tool: { name: 'finishSession', input: { reason: 'Replacement verified.' } },
    },
  ])
  const peer = createWorkerController(replacementPath)
  const drain = () =>
    command(process.execPath, ['--import', 'tsx/esm', 'src/drain-runner.ts', drainKey!], {
      cwd: workerDirectory,
      timeout: 30000,
      env: { ...process.env, NODE_ENV: 'test' },
    })
  const state = () =>
    prisma.runnerEnrollment
      .findUnique({
        where: { runnerId_bootId: primary },
        select: { state: true },
      })
      .then((row) => row?.state)
  let sessionId = ''
  const attempts = () =>
    prisma.sessionAttempt.findMany({ where: { sessionId }, orderBy: { generation: 'asc' } })
  const main = page.getByRole('main')

  try {
    await test.step('run a real checkpointed session on the original boot', async () => {
      await worker.start(initial.url)
      await createSessionViaHome(page, {
        mode: 'AGENT',
        prompt: PROMPT_PREFIX + ' ' + runId + ' Save a note before replacing the runner.',
      })
      sessionId = new URL(page.url()).pathname.split('/').pop()!
      await expect.poll(() => initial.requests).toBe(2)
      expect(await state()).toBe('READY')
      expect((await attempts())[0]?.sandboxBootId).toBe(primary.bootId)
    })
    await test.step('start the replacement and deny takeover while the original attempt is live', async () => {
      await peer.start(recovered.url)
      await expect(drain()).rejects.toMatchObject({ code: 2 })
      expect(await state()).toBe('DRAINING')
      expect(
        await prisma.runnerEnrollment.findUnique({ where: { runnerId_bootId: replacement } }),
      ).toBeNull()
      expect((await attempts())[0]?.status).toBe('EXECUTING')
      expect(recovered.requests).toBe(0)
    })
    await test.step('stop the original attempt and retire its drained boot', async () => {
      await main.getByRole('button', { name: 'Stop', exact: true }).click()
      await expectForgeWaiting(page, 'AGENT')
      await expect.poll(async () => (await attempts())[0]?.status).toBe('ENDED')
      await drain()
      expect(await state()).toBe('RETIRED')
      await expect
        .poll(
          async () =>
            (await prisma.runnerEnrollment.findUnique({ where: { runnerId_bootId: replacement } }))
              ?.state,
        )
        .toBe('READY')
    })
    await test.step('resume the same session from its checkpoint on the replacement boot', async () => {
      await main.getByRole('textbox').fill('Read the saved note.')
      await main.getByRole('button', { name: 'Send', exact: true }).click()
      await expect.poll(() => recovered.completedRequests).toBe(2)
      await expectForgeWaiting(page, 'AGENT')
      const [first, second] = await attempts()
      expect(second?.sandboxBootId).toBe(replacement.bootId)
      expect(second?.generation).toBe(first!.generation + 1)
      const results = await prisma.sessionStep.findMany({
        where: { sessionId, type: 'TOOL_RESULT' },
      })
      expect(
        results.some(({ content }) => {
          const result = content as { toolName?: string; output?: string; isError?: boolean }
          return result.toolName === 'readFile' && !result.isError && result.output?.includes(text)
        }),
      ).toBe(true)
      await expect.poll(async () => (await attempts())[1]?.status).toBe('ENDED')
    })
  } finally {
    await peer.stop()
    await prisma.$disconnect()
  }
})
