import { test, expect } from '../../fixtures.ts'
import { PROMPT_PREFIX } from '../../helpers/env.ts'
import { createSessionViaHome } from '../../helpers/ui.ts'

test('a full owner queue preserves idempotency and denies excess work', async ({ page, runId }) => {
  test.skip(
    process.env.FORGE_TEST_IDLE_QUEUE !== '1',
    'Requires a dedicated idle database without consumers',
  )
  const sessions = '/api/sessions'
  const prefix = PROMPT_PREFIX + ' ' + runId
  let data: Record<string, string> = {}
  let key = ''
  let first = ''
  const send = (id: string) =>
    page.request.post(sessions, { data, headers: { 'Idempotency-Key': id } })
  const ids: string[] = []
  try {
    await test.step('queue a real browser submission without a worker', async () => {
      const pending = page.waitForRequest(
        (r) => r.method() === 'POST' && new URL(r.url()).pathname === sessions,
      )
      await createSessionViaHome(page, { mode: 'ASK', prompt: prefix + ' queue test' })
      const request = await pending
      key = request.headers()['idempotency-key']!
      expect(key).toBeTruthy()
      data = request.postDataJSON()
      first = new URL(page.url()).pathname.split('/').pop()!
      ids.push(first)
    })
    await test.step('race submissions for the last available slot', async () => {
      const results = await Promise.all(Array.from({ length: 16 }, (_, n) => send(runId + '-' + n)))
      for (const result of results)
        if (result.status() === 201) ids.push((await result.json()).sessionId)
      expect(ids).toHaveLength(16)
      const rejected = results.filter((r) => r.status() === 429)
      expect(rejected).toHaveLength(1)
      expect(rejected[0]?.headers()['retry-after']).toBe('10')
    })
    await test.step('return the original session on retry even at capacity', async () => {
      const replay = await send(key)
      expect(replay.status()).toBe(200)
      expect((await replay.json()).sessionId).toBe(first)
    })
  } finally {
    await test.step('cancel only this test’s queued sessions', async () => {
      for (const id of ids)
        expect((await page.request.post(sessions + '/' + id + '/stop')).ok()).toBe(true)
    })
  }
})
