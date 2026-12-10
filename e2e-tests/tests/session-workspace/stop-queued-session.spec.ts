import { test, expect } from '../../fixtures.ts'
import { PROMPT_PREFIX } from '../../helpers/env.ts'
import { createSessionViaHome, expectForgeWaiting, SESSION_URL_PATTERN } from '../../helpers/ui.ts'

test('stopping a queued session from the composer ends the run and keeps the transcript after reload', async ({
  page,
  runId,
}) => {
  const prompt = `${PROMPT_PREFIX} ${runId} queued session to stop`
  const transcript = page.getByRole('main')

  await test.step('the user submits a question that is still queued', async () => {
    await createSessionViaHome(page, { prompt, mode: 'ASK' })
  })

  await test.step('the user presses Stop in the composer', async () => {
    await transcript.getByRole('button', { name: 'Stop', exact: true }).click()
  })

  await test.step('the session waits for input and the composer switches back to Send', async () => {
    await expectForgeWaiting(page, 'ASK')
    await expect(transcript.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0)
  })

  await test.step('after reload, the transcript and waiting state are unchanged', async () => {
    await page.reload()
    await expect(transcript.getByText(prompt)).toBeVisible()
    await expectForgeWaiting(page, 'ASK')
    await expect(transcript.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
    await expect(page).toHaveURL(SESSION_URL_PATTERN)
  })
})

test('stopping a running session cancels its pending response and persists the pause', async ({
  page,
  runId,
  worker,
  modelFixtures,
}) => {
  const prompt = `${PROMPT_PREFIX} ${runId} wait for a model response, then read the readme`
  const transcript = page.getByRole('main')
  const model = await modelFixtures([
    {
      text: 'I am reading the repository.',
      afterTextDelayMs: 60_000,
      tool: { name: 'readFile', input: { path: '/workspace/repo/README.md' } },
    },
  ])

  await test.step('start a real worker attempt and wait for model inference to begin', async () => {
    await createSessionViaHome(page, { prompt, mode: 'ASK' })
    await worker.start(model.url)
    await expect(transcript.getByText('I am reading the repository.')).toBeVisible({
      timeout: 30_000,
    })
    expect(model.completedRequests).toBe(0)
  })

  await test.step('stop the attempt through the composer while inference is pending', async () => {
    await transcript.getByRole('button', { name: 'Stop', exact: true }).click()
    await expectForgeWaiting(page, 'ASK')
    await expect(transcript.getByText('I am reading the repository.')).toHaveCount(0)
  })

  await test.step('reload and verify the pause was persisted without showing the cancelled response', async () => {
    await page.reload()
    await expectForgeWaiting(page, 'ASK')
    await expect(transcript.getByText(prompt)).toBeVisible()
    await expect(transcript.getByText('I am reading the repository.')).toHaveCount(0)
  })
})
