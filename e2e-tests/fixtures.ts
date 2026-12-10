import { test as base, expect } from '@playwright/test'
import { cleanupRunSessions, settleRunSessions } from './helpers/cleanup.ts'
import { createWorkerController, type WorkerController } from './helpers/worker.ts'
import { startModelFixture } from './helpers/model.ts'

interface E2EFixtures {
  runId: string
  worker: WorkerController
  modelFixtures: typeof startModelFixture
  cleanupSessions: void
}

export const test = base.extend<E2EFixtures>({
  modelFixtures: async ({}, use) => {
    const fixtures: Awaited<ReturnType<typeof startModelFixture>>[] = []
    try {
      await use(async (steps) => {
        const fixture = await startModelFixture(steps)
        fixtures.push(fixture)
        return fixture
      })
    } finally {
      await Promise.all(fixtures.map((fixture) => fixture.close()))
    }
  },
  runId: async ({}, use) => {
    await use(`${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  },
  worker: async ({ runId }, use) => {
    const worker = createWorkerController()
    await use(worker)
    try {
      await settleRunSessions(runId)
    } finally {
      await worker.stop()
    }
  },
  cleanupSessions: [
    async ({ runId }, use) => {
      await use()
      await cleanupRunSessions(runId)
    },
    { auto: true },
  ],
})

export { expect }
