import { createHmac, randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'

const WEBHOOK_PATH = '/api/webhooks/github'
const GITHUB_CALLBACK_PATH = '/api/github/callback'
const SESSION_PATH = '/api/sessions'
const BODY_LIMIT_BYTES = 1024 * 1024
const UNKNOWN_INSTALLATION_ID = 9_007_199_254_740_990

test('verifies github webhook signatures and deduplicates deliveries', async ({ request }) => {
  const secret = process.env.GITHUB_WEBHOOK_SECRET
  if (!secret) throw new Error('GITHUB_WEBHOOK_SECRET is required for webhook tests')
  const data = JSON.stringify({ action: 'created', installation: { id: UNKNOWN_INSTALLATION_ID } })
  const headers = {
    'content-type': 'application/json',
    'x-github-event': 'installation',
    'x-github-delivery': randomUUID(),
  }

  await test.step('reject an unsigned webhook', async () => {
    expect((await request.post(WEBHOOK_PATH, { data, headers })).status()).toBe(401)
  })

  await test.step('authenticate the raw payload and apply the delivery once', async () => {
    const signature = createHmac('sha256', secret).update(data).digest('hex')
    const signedHeaders = { ...headers, 'x-hub-signature-256': `sha256=${signature}` }
    const deliveries = await Promise.all([
      request.post(WEBHOOK_PATH, { data, headers: signedHeaders }),
      request.post(WEBHOOK_PATH, { data, headers: signedHeaders }),
    ])
    const outcomes = await Promise.all(deliveries.map((response) => response.json()))
    expect(deliveries.every((response) => response.ok())).toBe(true)
    expect(outcomes.map((body) => body.duplicate).sort()).toEqual([false, true])
  })

  await test.step('accept a signed removal containing only GitHub identifiers', async () => {
    const removal = JSON.stringify({
      installation: { id: UNKNOWN_INSTALLATION_ID },
      repositories_removed: [{ id: 1 }],
    })
    const signature = createHmac('sha256', secret).update(removal).digest('hex')
    const response = await request.post(WEBHOOK_PATH, {
      data: removal,
      headers: {
        ...headers,
        'x-github-event': 'installation_repositories',
        'x-github-delivery': randomUUID(),
        'x-hub-signature-256': `sha256=${signature}`,
      },
    })
    expect(response.ok()).toBe(true)
  })
})

test('rejects unbound github links and oversized session requests', async ({ request }) => {
  await test.step('reject an installation id without a server-issued state', async () => {
    const response = await request.get(GITHUB_CALLBACK_PATH, { params: { installation_id: '999' } })
    expect(response.status()).toBe(400)
  })

  await test.step('reject an oversized session body before parsing it', async () => {
    const response = await request.post(SESSION_PATH, {
      data: { prompt: 'a'.repeat(BODY_LIMIT_BYTES) },
    })
    expect(response.status()).toBe(413)
  })
})
