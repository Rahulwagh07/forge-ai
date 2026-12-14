import { test, expect } from '../../fixtures.ts'
import { PROMPT_PREFIX } from '../../helpers/env.ts'
import { createSessionViaHome, expectForgeWaiting } from '../../helpers/ui.ts'
import { listAppSessions } from '../../helpers/app-api.ts'

test('an expired Firecracker worker releases its reservation only after cleanup', async ({
  page,
  worker,
  modelFixtures,
  runId,
}) => {
  test.skip(process.env.SANDBOX_PROVIDER !== 'firecracker', 'Requires a real Firecracker host')
  const file = '/workspace/repo/docs/recovery.txt'
  const model = await modelFixtures([
    {
      text: 'Saving the note.',
      tool: { name: 'writeFile', input: { path: file, content: runId } },
    },
    {
      text: 'Holding the guest open.',
      afterTextDelayMs: 60000,
      tool: { name: 'finishSession', input: { reason: 'Should be interrupted.' } },
    },
    { text: 'Reading the recovered note.', tool: { name: 'readFile', input: { path: file } } },
    {
      text: 'Recovered.',
      tool: { name: 'finishSession', input: { reason: 'Verified recovery.' } },
    },
  ])
  const status = async () => (await listAppSessions(page.request, runId))[0]?.status
  await test.step('crash the worker immediately after a real checkpoint', async () => {
    await worker.start(model.url)
    await createSessionViaHome(page, {
      mode: 'AGENT',
      prompt: PROMPT_PREFIX + ' ' + runId + ' Save the note.',
    })
    await expect.poll(() => model.requests).toBe(2)
    await worker.crash()
  })
  await test.step('restart the worker and wait for expiry and verified cleanup', async () => {
    await worker.start(model.url)
    expect(await status()).toBe('RUNNING')
    await expect.poll(status, { timeout: 155000, intervals: [3000] }).toBe('PAUSED')
    expect(model.requests).toBe(2)
  })
  await test.step('resume from the saved note after the original grant expires', async () => {
    await page.reload()
    const main = page.getByRole('main')
    await main.getByRole('textbox').fill('Read the recovered note.')
    await main.getByRole('button', { name: 'Send', exact: true }).click()
    await expect.poll(() => model.requests).toBe(4)
    await expectForgeWaiting(page, 'AGENT')
  })
})
