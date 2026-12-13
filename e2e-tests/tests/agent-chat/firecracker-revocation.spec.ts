import { createHmac, randomUUID } from 'node:crypto'
import { prisma } from '../../../packages/db/index.ts'
import { test, expect } from '../../fixtures.ts'
import { PROMPT_PREFIX, TEST_REPO_FULL_NAME, TEST_USER_ID } from '../../helpers/env.ts'
import { createSessionViaHome } from '../../helpers/ui.ts'

test('a signed suspension stops execution on a Firecracker guest', async ({
  page,
  worker,
  modelFixtures,
  runId,
}) => {
  test.skip(
    process.env.FORGE_TEST_INSTALLATION_SUSPEND !== '1' ||
      process.env.SANDBOX_PROVIDER !== 'firecracker',
    'Requires an isolated installation fixture database',
  )
  const db = new URL(process.env.DATABASE_URL!)
  expect(db.hostname).toBe('127.0.0.1')
  expect(db.pathname).toBe('/forge_firecracker_test')
  const repo = await prisma.repo.findFirstOrThrow({
    where: { fullName: TEST_REPO_FULL_NAME, installation: { userId: TEST_USER_ID } },
    include: { installation: true },
  })
  const { id, installationId, revokedAt, revision } = repo.installation
  expect(revokedAt).toBeNull()
  const secret = process.env.GITHUB_WEBHOOK_SECRET
  expect(secret).toBeTruthy()
  const delivery = randomUUID()
  const payload = JSON.stringify({
    action: 'suspend',
    installation: { id: Number(installationId) },
  })
  const hold = 'Waiting for the installation suspension.'
  let sessionId = ''
  const model = await modelFixtures([
    {
      text: 'Reading the repository.',
      tool: { name: 'readFile', input: { path: '/workspace/repo/README.md' } },
    },
    {
      text: hold,
      afterTextDelayMs: 60000,
      tool: { name: 'finishSession', input: { reason: 'Unexpected completion.' } },
    },
  ])
  try {
    await test.step('boot a real guest and wait for the model to stream', async () => {
      await worker.start(model.url)
      await createSessionViaHome(page, {
        mode: 'ASK',
        prompt: PROMPT_PREFIX + ' ' + runId + ' Read README.',
      })
      sessionId = new URL(page.url()).pathname.split('/').pop()!
      await expect(page.getByText(hold, { exact: true }).first()).toBeVisible()
      expect(model.completedRequests).toBe(1)
    })
    await test.step('send a signed suspension through the webhook route', async () => {
      const response = await page.request.post('/api/webhooks/github', {
        data: payload,
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'installation',
          'x-github-delivery': delivery,
          'x-hub-signature-256':
            'sha256=' + createHmac('sha256', secret!).update(payload).digest('hex'),
        },
      })
      expect(response.ok()).toBe(true)
      expect((await page.request.get('/api/sessions/' + sessionId + '/diff')).status()).toBe(404)
    })
    await test.step('wait for confirmed VM cleanup without completing the interrupted model call', async () => {
      await expect
        .poll(
          async () =>
            (await prisma.sessionAttempt.findFirstOrThrow({ where: { sessionId } })).status,
          { timeout: 12000 },
        )
        .toBe('ENDED')
      expect(
        (await prisma.session.findUniqueOrThrow({ where: { id: sessionId } })).sandboxId,
      ).toBeNull()
      expect(model.completedRequests).toBe(1)
    })
  } finally {
    await prisma.$transaction([
      prisma.githubInstallation.updateMany({
        where: { id, revision: revision + 1, revokedAt: { not: null } },
        data: { revokedAt: null, revision },
      }),
      prisma.githubWebhookDelivery.deleteMany({ where: { id: delivery } }),
    ])
    await prisma.$disconnect()
  }
})
