import { test, expect } from '../../fixtures.ts'
import { PROMPT_PREFIX, README_HEADING } from '../../helpers/env.ts'
import { createSessionViaHome, expectForgeWaiting } from '../../helpers/ui.ts'

const STARTUP_BUDGET_MS = 5_000
const REPOSITORY_FILE = '/workspace/repo/README.md'
const now = () => performance.timeOrigin + performance.now()

test('Firecracker serves the first repository read within five seconds of browser submission', async ({
  page,
  worker,
  modelFixtures,
  runId,
}, testInfo) => {
  test.skip(process.env.SANDBOX_PROVIDER !== 'firecracker', 'Requires the real Firecracker runner')

  let startedAt: number | undefined
  let readArrivedAt: number | undefined
  const browser: Record<string, number> = {}
  let vmId: string | undefined
  let result: { elapsedMs: number; hasExpectedContent: boolean; isError: boolean } | undefined
  await test.step('ready the worker and listen for committed progress in the browser', async () => {
    const model = await modelFixtures([
      {
        text: 'Reading the repository.',
        tool: { name: 'readFile', input: { path: REPOSITORY_FILE } },
      },
      { text: 'Read complete.', tool: { name: 'finishSession', input: { reason: 'Done.' } } },
    ])
    await worker.start(model.url, true)
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/sessions') {
        browser.createRequested = now()
      }
    })
    page.on('response', (response) => {
      const path = new URL(response.url()).pathname
      if (path === '/api/sessions' && response.status() === 201) browser.createResponded = now()
      if (/^\/api\/sessions\/[^/]+\/stream$/.test(path) && response.ok()) {
        browser.streamConnected ??= now()
      }
    })
    await page.exposeFunction(
      'observeFirecrackerProgress',
      (event: {
        type: string
        sandboxId?: string
        result?: { toolName: string; input: { path?: string }; output?: string; isError?: boolean }
      }) => {
        if (event.type === 'sandbox_created') vmId = event.sandboxId
        const tool = event.result
        if (
          result === undefined &&
          startedAt !== undefined &&
          event.type === 'tool_result' &&
          tool?.toolName === 'readFile' &&
          tool.input.path === REPOSITORY_FILE
        ) {
          readArrivedAt = now()
          result = {
            elapsedMs: readArrivedAt - startedAt,
            hasExpectedContent: tool.output?.includes(README_HEADING) === true,
            isError: tool.isError === true,
          }
        }
      },
    )
    await page.addInitScript(() => {
      window.EventSource = class extends EventSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options)
          if (/^\/api\/sessions\/[^/]+\/stream$/.test(new URL(url, location.href).pathname)) {
            this.addEventListener('committed', (event: MessageEvent<string>) => {
              const browser = window as Window & {
                observeFirecrackerProgress?: (payload: unknown) => void
              }
              browser.observeFirecrackerProgress?.(JSON.parse(event.data))
            })
          }
        }
      }
    })
  })

  await test.step('submit an Ask session from the home composer', async () => {
    await createSessionViaHome(page, {
      prompt: `${PROMPT_PREFIX} ${runId} Read README.md from the checked-out repository.`,
      mode: 'ASK',
      beforeSend: () => {
        startedAt = now()
        browser.submitted = startedAt
      },
    })
  })

  await test.step('verify a fresh Firecracker VM returned the real README within the budget', async () => {
    await expect.poll(() => result !== undefined, { intervals: [25, 50, 100] }).toBe(true)
    if (!result) throw new Error('The browser did not receive the repository tool result')
    const sessionId = new URL(page.url()).pathname.split('/').at(-1)!
    await expect.poll(() => worker.startupTiming(sessionId), { timeout: 5_000 }).toBeDefined()
    await testInfo.attach('firecracker-startup.json', {
      body: JSON.stringify({
        ...result,
        browser: { ...browser, readArrivedAt },
        worker: worker.startupTiming(sessionId),
      }),
      contentType: 'application/json',
    })
    expect(vmId).toMatch(/^[0-9a-f-]{36}$/)
    expect(result.isError).toBe(false)
    expect(result.hasExpectedContent).toBe(true)
    expect(result.elapsedMs).toBeLessThanOrEqual(STARTUP_BUDGET_MS)
  })

  await test.step('the Ask session waits for the next question', async () => {
    await expectForgeWaiting(page, 'ASK')
  })
})
