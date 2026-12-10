import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { test, expect } from '../../fixtures.ts'
import { BASE_URL, PROMPT_PREFIX, SESSION_TIMEOUT_MS } from '../../helpers/env.ts'
import { createSessionViaHome, expectForgeWaiting } from '../../helpers/ui.ts'

const runCommand = promisify(execFile)
const REDIS_CONTAINER = 'forge-e2e-replay-redis'
const REDIS_TEST_LABEL = 'forge.e2e.replay'
const REDIS_CONTAINER_PORT = '6379/tcp'
const REPLAY_TIMEOUT_MS = 15_000
const INITIAL_TEXT = 'The first answer survived the Redis outage.'
const FOLLOW_UP_TEXT = 'This reply is streaming after Redis restarted.'

interface ReplayEvent {
  id: bigint
  payload: { type?: string; status?: string; step?: { text?: string } }
}

async function replayUntilIdle(url: URL, cookie: string, lastEventId?: bigint) {
  const response = await fetch(url, {
    headers: {
      cookie,
      ...(lastEventId === undefined ? {} : { 'Last-Event-ID': lastEventId.toString() }),
    },
    signal: AbortSignal.timeout(REPLAY_TIMEOUT_MS),
  })
  expect(response.ok).toBe(true)
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  const events: ReplayEvent[] = []
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) throw new Error('Replay ended before idle progress arrived')
      buffer += decoder.decode(value, { stream: true })
      let boundary: number
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const id = /^id: (\d+)$/m.exec(frame)?.[1]
        const data = /^data: (.+)$/m.exec(frame)?.[1]
        if (!id || !data) continue
        const payload = JSON.parse(data) as ReplayEvent['payload']
        events.push({ id: BigInt(id), payload })
        if (payload.type === 'status' && payload.status === 'AWAITING_INPUT') return events
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

test('replays committed progress across redis outage and resumes live delivery', async ({
  page,
  worker,
  runId,
  modelFixtures,
}) => {
  test.skip(
    process.env.FORGE_E2E_REPLAY_REDIS !== '1',
    'Requires the dedicated Redis outage fixture',
  )
  const { stdout } = await runCommand('docker', [
    'inspect',
    '--format',
    `{{index .Config.Labels "${REDIS_TEST_LABEL}"}}`,
    REDIS_CONTAINER,
  ])
  expect(stdout.trim()).toBe('true')
  const { stdout: binding } = await runCommand('docker', [
    'port',
    REDIS_CONTAINER,
    REDIS_CONTAINER_PORT,
  ])
  const redisUrl = new URL(process.env.REDIS_URL ?? '')
  expect(binding.trim()).toBe(redisUrl.host)
  const model = await modelFixtures([
    {
      text: INITIAL_TEXT,
      tool: { name: 'readFile', input: { path: '/workspace/repo/README.md' } },
    },
    {
      text: 'Read the requested file.',
      tool: { name: 'finishSession', input: { reason: 'Done.' } },
    },
    {
      text: FOLLOW_UP_TEXT,
      afterTextDelayMs: 10_000,
      tool: {
        name: 'finishSession',
        input: { reason: 'Answered the follow-up.' },
      },
    },
  ])

  try {
    await test.step('the worker runs and the browser catches up while Redis is stopped', async () => {
      await runCommand('docker', ['stop', '--time', '1', REDIS_CONTAINER])
      await createSessionViaHome(page, {
        prompt: `${PROMPT_PREFIX} ${runId} Read README.md while Redis is offline.`,
        mode: 'ASK',
      })
      await worker.start(model.url)
      await expect(page.getByText(INITIAL_TEXT, { exact: true })).toBeVisible({
        timeout: SESSION_TIMEOUT_MS,
      })
      await expectForgeWaiting(page, 'ASK')
    })

    await test.step('reconnect with the last event id and receive only newer committed events', async () => {
      const cookie = (await page.context().cookies(BASE_URL))
        .map(({ name, value }) => `${name}=${value}`)
        .join('; ')
      const sessionId = new URL(page.url()).pathname.split('/').at(-1)
      const url = new URL(`/api/sessions/${sessionId}/stream?cursor=0`, BASE_URL)
      const events = await replayUntilIdle(url, cookie)
      const answer = events.find(({ payload }) => payload.step?.text === INITIAL_TEXT)
      expect(answer).toBeDefined()
      const replayed = await replayUntilIdle(url, cookie, answer!.id)
      expect(replayed.map(({ id }) => id)).toEqual(
        events.filter(({ id }) => id > answer!.id).map(({ id }) => id),
      )
      expect(replayed[0]?.id).toBe(answer!.id + 1n)
    })
  } finally {
    await runCommand('docker', ['start', REDIS_CONTAINER])
  }

  await test.step('the restarted Redis service delivers provisional text before completion', async () => {
    const sessionId = new URL(page.url()).pathname.split('/').at(-1)
    await expect
      .poll(async () => {
        const { stdout: subscribers } = await runCommand('docker', [
          'exec',
          REDIS_CONTAINER,
          'redis-cli',
          '--raw',
          'PUBSUB',
          'NUMSUB',
          `session:${sessionId}:events`,
        ])
        return Number(subscribers.trim().split('\n').at(-1))
      })
      .toBeGreaterThan(0)
    await page.getByPlaceholder('Ask a question').fill('What did you read?')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(page.getByText(FOLLOW_UP_TEXT, { exact: true })).toBeVisible({
      timeout: SESSION_TIMEOUT_MS,
    })
    expect(model.completedRequests).toBe(2)
    await expectForgeWaiting(page, 'ASK')
    await page.reload()
    await expect(page.getByText(INITIAL_TEXT, { exact: true })).toHaveCount(1)
    await expect(page.getByText(FOLLOW_UP_TEXT, { exact: true })).toHaveCount(1)
  })
})
