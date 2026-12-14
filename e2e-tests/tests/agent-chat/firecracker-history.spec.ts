import { encode } from 'next-auth/jwt'
import { test, expect } from '../../fixtures.ts'
import { BASE_URL, PROMPT_PREFIX, SESSION_COOKIE_NAME, NEXTAUTH_SECRET } from '../../helpers/env.ts'
import { createSessionViaHome, expectForgeWaiting } from '../../helpers/ui.ts'

test('Firecracker history pages survive refresh and stay private', async ({
  worker,
  page,
  runId,
  modelFixtures,
  playwright,
}) => {
  test.skip(process.env.SANDBOX_PROVIDER !== 'firecracker', 'Requires the real Firecracker runner')
  const first = 'Initial repository inspection'
  const steps = Array.from({ length: 52 }, (_, i) => ({
    text: i === 0 ? first : 'Inspection number ' + i,
    afterTextDelayMs: i === 0 ? 4000 : 0,
    tool:
      i % 2
        ? { name: 'listDir', input: { path: '/workspace/repo' } }
        : { name: 'readFile', input: { path: '/workspace/repo/README.md' } },
  }))
  const model = await modelFixtures([
    ...steps,
    {
      text: 'Inspection finished.',
      tool: { name: 'finishSession', input: { reason: 'History ready.' } },
    },
  ])
  await test.step('see the streamed text before the first tool call completes', async () => {
    await worker.start(model.url)
    await createSessionViaHome(page, {
      mode: 'ASK',
      prompt: PROMPT_PREFIX + ' ' + runId + ' Inspect the repository.',
    })
    await expect(page.getByText(first, { exact: true }).first()).toBeVisible()
    expect(model.completedRequests).toBe(0)
  })
  await test.step('load older activity on demand after a full refresh', async () => {
    await expectForgeWaiting(page, 'ASK')
    expect(model.completedRequests).toBe(53)
    await page.reload()
    const older = page.getByRole('button', { name: 'Load earlier messages' })
    await expect(older).toBeVisible()
    await expect(page.getByText(first, { exact: true })).toHaveCount(0)
    await older.click()
    await expect(page.getByText(first, { exact: true })).toHaveCount(1)
    await expect(older).toHaveCount(0)
  })
  await test.step('deny another signed-in identity access to history, streams and mutations', async () => {
    const base = '/api' + new URL(page.url()).pathname
    const user = 'other-' + runId
    const value = await encode({
      token: { sub: user, dbUserId: user, googleId: user, email: user + '@example.invalid' },
      secret: NEXTAUTH_SECRET,
      salt: SESSION_COOKIE_NAME,
      maxAge: 120,
    })
    const other = await playwright.request.newContext({
      baseURL: BASE_URL,
      extraHTTPHeaders: { Cookie: SESSION_COOKIE_NAME + '=' + value, Origin: BASE_URL },
      timeout: 5000,
    })
    try {
      for (const suffix of ['/diff', '/stream', '/publish', '/history?before=unavailable']) {
        expect((await other.get(base + suffix)).status(), suffix).toBe(404)
      }
      for (const [suffix, data] of [
        ['/stop', {}],
        ['/resume', { action: 'wake' }],
        ['/messages', { message: 'unauthorized' }],
        ['/publish', { reviewDigest: '0'.repeat(64) }],
      ] as const) {
        expect((await other.post(base + suffix, { data })).status(), suffix).toBe(404)
      }
      expect((await other.delete(base)).status()).toBe(404)
    } finally {
      await other.dispose()
    }
  })
})
