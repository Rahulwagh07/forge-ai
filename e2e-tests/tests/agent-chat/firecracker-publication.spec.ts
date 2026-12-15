import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { test, expect } from '../../fixtures.ts'
import { BASE_URL, PROMPT_PREFIX, TEST_REPO_FULL_NAME } from '../../helpers/env.ts'
import { createSessionViaHome, expectForgeWaiting } from '../../helpers/ui.ts'

const workerDirectory = fileURLToPath(new URL('../../../apps/worker', import.meta.url))
const path = 'docs/forge-review.md'
const note = '# Forge review\n\nThis draft verifies workspace checkpoint publication.\n'
const run = promisify(execFile)

test('approved Firecracker checkpoint reconciles lost branch and draft PR responses', async ({
  page,
  worker,
  modelFixtures,
  runId,
}) => {
  test.skip(
    process.env.SANDBOX_PROVIDER !== 'firecracker' ||
      process.env.FORGE_TEST_PUBLISH !== TEST_REPO_FULL_NAME,
    'Requires explicit authorization to publish to the fixture repository',
  )
  const dialog = page.getByRole('dialog', { name: 'Review draft PR' })
  const open = page.getByRole('button', { name: 'Review draft PR' })
  let id = ''
  let endpoint = ''
  const invoke = async (lose = '') =>
    run(process.execPath, ['--import', 'tsx/esm', 'src/publish.ts', id], {
      cwd: workerDirectory,
      timeout: 60000,
      env: { ...process.env, NODE_ENV: 'test', FORGE_TEST_LOSE_RESPONSE: lose },
    })
  await test.step('save a documentation change in a fresh VM', async () => {
    const model = await modelFixtures([
      {
        text: 'Adding the review note.',
        tool: { name: 'writeFile', input: { path: '/workspace/repo/' + path, content: note } },
      },
      {
        text: 'Ready for review.',
        tool: { name: 'finishSession', input: { reason: 'Review the note.' } },
      },
    ])
    await worker.start(model.url)
    await createSessionViaHome(page, {
      mode: 'AGENT',
      prompt: PROMPT_PREFIX + ' ' + runId + ' Write the review note.',
    })
    await expectForgeWaiting(page, 'AGENT')
    endpoint = '/api' + new URL(page.url()).pathname + '/publish'
    await expect.poll(async () => (await page.request.get(endpoint)).status()).toBe(200)
  })
  await test.step('reject an unrelated digest and inspect the saved patch', async () => {
    const denied = await page.request.post(endpoint, {
      headers: { Origin: BASE_URL },
      data: { reviewDigest: '0'.repeat(64) },
    })
    expect(denied.status()).toBe(409)
    await page.getByRole('tab', { name: /Changes/ }).click()
    await open.click()
    await expect(dialog).toContainText(TEST_REPO_FULL_NAME)
    await expect(dialog).toContainText(path)
    await expect(dialog).toContainText('+This draft verifies workspace checkpoint publication.')
  })
  await test.step('approve exactly once and verify the durable intent', async () => {
    const response = page.waitForResponse(
      (r) => r.url().endsWith(endpoint) && r.request().method() === 'POST',
    )
    await dialog.getByRole('button', { name: 'Approve and create draft PR' }).click()
    const accepted = await response
    expect(accepted.status()).toBe(202)
    id = (await accepted.json()).publicationId
    expect(id).toBeTruthy()
  })
  await test.step('lose the ref creation response then reconcile the existing ref', async () => {
    await invoke('ref')
    expect((await (await page.request.get(endpoint)).json()).intent.state).toBe('CREATING_REF')
  })
  await test.step('lose the draft response then reconcile its exact head and base', async () => {
    await invoke('pr')
    expect((await (await page.request.get(endpoint)).json()).intent.state).toBe('CREATING_PR')
    await expect
      .poll(
        async () => {
          await invoke()
          return (await (await page.request.get(endpoint)).json()).intent.state
        },
        { timeout: 45000 },
      )
      .toBe('PUBLISHED')
    await open.click()
    const link = dialog.getByRole('link', { name: /Draft PR #/ })
    await expect(link).toBeVisible()
    console.log('Verified draft', await link.getAttribute('href'))
  })
})
