import { prisma } from './db'
import type { Prisma } from './generated/prisma/client'

export interface EnrolledRunnerBoot {
  runnerId: string
  bootId: string
  releaseSha256: string
}

const READY_TTL_MS = 12_000

export async function tryLockRunner(tx: Prisma.TransactionClient, runnerId: string) {
  const [row] = await tx.$queryRaw<{ acquired: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(hashtextextended(${runnerId}::uuid::text, 0)) AS acquired
  `
  return row?.acquired === true
}

/** The caller reports readiness only after the configured runner accepts signed admission. */
export function recordRunnerReady(runner: EnrolledRunnerBoot) {
  const { runnerId, bootId, releaseSha256 } = runner
  return prisma.$transaction(async (tx) => {
    if (!(await tryLockRunner(tx, runnerId))) return false
    const updated = await tx.$executeRaw`
      INSERT INTO "RunnerEnrollment" ("runnerId", "bootId", "releaseSha256", "state", "lastReadyAt")
      SELECT ${runnerId}::uuid, ${bootId}::uuid, ${releaseSha256}, 'READY', timezone('UTC', clock_timestamp())
      WHERE NOT EXISTS (
        SELECT FROM "RunnerEnrollment" WHERE "runnerId" = ${runnerId}::uuid
          AND "bootId" <> ${bootId}::uuid AND "state" <> 'RETIRED'
      ) AND NOT EXISTS (
        SELECT FROM "SessionAttempt" WHERE "sandboxRunnerId" = ${runnerId}::uuid
          AND "sandboxBootId" <> ${bootId}::uuid AND "status" <> 'ENDED'
      )
      ON CONFLICT ("runnerId", "bootId") DO UPDATE SET "lastReadyAt" = EXCLUDED."lastReadyAt"
      WHERE "RunnerEnrollment"."state" = 'READY'
        AND "RunnerEnrollment"."releaseSha256" = EXCLUDED."releaseSha256"
    `
    return updated === 1
  })
}

export async function runnerSlotAvailable(
  tx: Prisma.TransactionClient,
  runner: EnrolledRunnerBoot,
) {
  if (!(await tryLockRunner(tx, runner.runnerId))) return false
  const [row] = await tx.$queryRaw<{ available: boolean }[]>`
    SELECT EXISTS (
      SELECT FROM "RunnerEnrollment" WHERE "runnerId" = ${runner.runnerId}::uuid
        AND "bootId" = ${runner.bootId}::uuid AND "releaseSha256" = ${runner.releaseSha256}
        AND "state" = 'READY'
        AND "lastReadyAt" > timezone('UTC', clock_timestamp()) - ${READY_TTL_MS} * interval '1 millisecond'
    ) AND NOT EXISTS (
      SELECT FROM "SessionAttempt" WHERE "sandboxRunnerId" = ${runner.runnerId}::uuid AND "status" <> 'ENDED'
    ) AS available
  `
  return row?.available === true
}

export function beginRunnerDrain(runner: EnrolledRunnerBoot) {
  return prisma.$transaction(async (tx) => {
    if (!(await tryLockRunner(tx, runner.runnerId))) return false
    const result = await tx.runnerEnrollment.updateMany({
      where: { ...runner, state: { in: ['READY', 'DRAINING'] } },
      data: { state: 'DRAINING' },
    })
    return result.count === 1
  })
}

/** The caller must first confirm an empty drain inventory on this exact boot. */
export function retireDrainedRunner(runner: EnrolledRunnerBoot) {
  return prisma.$transaction(async (tx) => {
    if (!(await tryLockRunner(tx, runner.runnerId))) return false
    const active = await tx.sessionAttempt.findFirst({
      where: { sandboxRunnerId: runner.runnerId, status: { not: 'ENDED' } },
      select: { id: true },
    })
    if (active) return false
    const result = await tx.runnerEnrollment.updateMany({
      where: { ...runner, state: 'DRAINING' },
      data: { state: 'RETIRED' },
    })
    return result.count === 1
  })
}
