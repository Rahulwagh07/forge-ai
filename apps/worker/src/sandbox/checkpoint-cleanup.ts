import { prisma } from '@repo/db'
import { env } from '../env.ts'
import { log } from '../runtime/log.ts'
import type { CheckpointStore } from './checkpoint-store.ts'

export function startCheckpointCleanup(store: CheckpointStore) {
  let running: Promise<void> | undefined
  const tick = () => {
    running ??= reap()
      .catch(() => log.warn('workspace checkpoint cleanup will retry'))
      .finally(() => {
        running = undefined
      })
  }
  const reap = async () => {
    const batch = await prisma.checkpointDeletion.findMany({
      orderBy: { createdAt: 'asc' },
      take: 8,
    })
    for (const { objectKey, objectVersion } of batch) {
      try {
        await store.remove(objectKey, objectVersion)
        await prisma.checkpointDeletion.deleteMany({ where: { objectKey, objectVersion } })
      } catch {
        await prisma.checkpointDeletion.updateMany({
          where: { objectKey, objectVersion },
          data: { createdAt: new Date() },
        })
        log.warn('workspace checkpoint object deletion will retry')
      }
    }
  }
  const timer = setInterval(tick, env.SANDBOX_REAPER_INTERVAL_MS)
  timer.unref()
  tick()
  return async () => {
    clearInterval(timer)
    await running
  }
}
