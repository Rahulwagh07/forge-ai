import { appendSessionEvent } from './session-attempts'
import { prisma } from './db'
import { Prisma } from './generated/prisma/client'

export interface EnrolledRunnerBoot {
  runnerId: string
  bootId: string
  releaseSha256: string
  endpoint?: string
  instance?: { account: string; region: string; id: string }
  sandboxSlots?: number
}

export const READY_TTL_MS = 12_000

export async function tryLockRunner(tx: Prisma.TransactionClient, runnerId: string) {
  const [row] = await tx.$queryRaw<{ acquired: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(hashtextextended(${runnerId}::uuid::text, 0)) AS acquired
  `
  return row?.acquired === true
}

/** Ends every open attempt bound to a dead boot and pauses interrupted sessions. */
async function endBootAttempts(
  tx: Prisma.TransactionClient,
  runnerId: string,
  bootId: string,
  terminalReason: string,
) {
  const attempts = await tx.sessionAttempt.findMany({
    where: { sandboxRunnerId: runnerId, sandboxBootId: bootId, status: { not: 'ENDED' } },
  })
  for (const attempt of attempts) {
    const [session] = await tx.$queryRaw<{ status: string }[]>`
      SELECT "status" FROM "Session" WHERE "id" = ${attempt.sessionId}
        AND "generation" = ${attempt.generation} FOR UPDATE
    `
    if (!session) throw new Error('Attempt generation changed during retirement')
    const ended = await tx.sessionAttempt.updateMany({
      where: { id: attempt.id, status: { not: 'ENDED' } },
      data: { status: 'ENDED', endedAt: new Date(), cleanupRetryAt: null, terminalReason },
    })
    if (ended.count) {
      const interrupted = session.status === 'RUNNING'
      await tx.session.update({
        where: { id: attempt.sessionId },
        data: { sandboxId: null, ...(interrupted ? { status: 'PAUSED', completedAt: null } : {}) },
      })
      if (interrupted)
        await appendSessionEvent(tx, attempt.sessionId, attempt.generation, 'stream', {
          type: 'status',
          status: 'PAUSED',
          error: 'Runner terminated. Resume from the last saved workspace.',
        })
      await appendSessionEvent(tx, attempt.sessionId, attempt.generation, 'attempt_ended', {
        status: interrupted ? 'PAUSED' : session.status,
      })
    }
  }
}

/** The caller reports readiness only after the configured runner accepts signed admission. */
function readyBoot(runner: EnrolledRunnerBoot) {
  return Prisma.sql`
    "runnerId" = ${runner.runnerId}::uuid AND "bootId" = ${runner.bootId}::uuid
      AND "releaseSha256" = ${runner.releaseSha256} AND "state" = 'READY'
      AND "ec2Account" IS NOT DISTINCT FROM ${runner.instance?.account ?? null}::text
      AND "ec2Region" IS NOT DISTINCT FROM ${runner.instance?.region ?? null}::text
      AND "ec2InstanceId" IS NOT DISTINCT FROM ${runner.instance?.id ?? null}::text
  `
}

export function recordRunnerReady(runner: EnrolledRunnerBoot) {
  const { runnerId, endpoint, sandboxSlots = 1 } = runner
  return prisma.$transaction(async (tx) => {
    if (!(await tryLockRunner(tx, runnerId))) return false
    const refreshed = await tx.$executeRaw`
      UPDATE "RunnerEnrollment"
      SET "lastReadyAt" = timezone('UTC', clock_timestamp()),
          "endpoint" = ${endpoint ?? null}, "sandboxSlots" = ${sandboxSlots}::integer
      WHERE ${readyBoot(runner)}
    `
    if (refreshed) return true

    return enrollNewBoot(tx, runner)
  })
}

async function enrollNewBoot(tx: Prisma.TransactionClient, runner: EnrolledRunnerBoot) {
  const { runnerId, bootId, releaseSha256, endpoint, instance, sandboxSlots = 1 } = runner
  const location = instance && {
    ec2Account: instance.account,
    ec2Region: instance.region,
    ec2InstanceId: instance.id,
  }
  const previous =
    location &&
    (await tx.runnerEnrollment.findFirst({
      where: { ...location, state: { not: 'RETIRED' } },
      select: { runnerId: true, bootId: true },
    }))
  if (previous && !(await tryLockRunner(tx, previous.runnerId))) return false

  // Reject stale heartbeats before retiring any boot or ending its attempts.
  const conflict = await tx.runnerEnrollment.findFirst({
    where: {
      runnerId,
      OR: [{ bootId }, { state: { not: 'RETIRED' }, NOT: previous ?? undefined }],
    },
    select: { bootId: true },
  })
  if (conflict) return false

  const active = await tx.sessionAttempt.findFirst({
    where: {
      sandboxRunnerId: runnerId,
      sandboxBootId: { not: bootId },
      status: { not: 'ENDED' },
      NOT: previous
        ? { sandboxRunnerId: previous.runnerId, sandboxBootId: previous.bootId }
        : undefined,
    },
    select: { id: true },
  })
  if (active) return false

  if (previous) {
    await tx.runnerEnrollment.update({
      where: { runnerId_bootId: previous },
      data: { state: 'RETIRED' },
    })
    await endBootAttempts(
      tx,
      previous.runnerId,
      previous.bootId,
      'Runner host rebooted; previous boot superseded',
    )
  }
  await tx.$executeRaw`
      INSERT INTO "RunnerEnrollment" (
        "runnerId", "bootId", "releaseSha256", "state", "lastReadyAt",
        "endpoint", "ec2Account", "ec2Region", "ec2InstanceId", "sandboxSlots"
      ) VALUES (
        ${runnerId}::uuid, ${bootId}::uuid, ${releaseSha256}, 'READY', timezone('UTC', clock_timestamp()),
        ${endpoint ?? null}, ${instance?.account ?? null}, ${instance?.region ?? null},
        ${instance?.id ?? null}, ${sandboxSlots}::integer
      )
    `
  return true
}

export async function runnerSlotAvailable(
  tx: Prisma.TransactionClient,
  runner: EnrolledRunnerBoot,
) {
  if (!(await tryLockRunner(tx, runner.runnerId))) return false
  const [boot] = await tx.$queryRaw<{ sandboxSlots: number }[]>`
    SELECT "sandboxSlots" FROM "RunnerEnrollment"
    WHERE ${readyBoot(runner)}
      AND "endpoint" IS NOT DISTINCT FROM ${runner.endpoint ?? null}::text
      AND "lastReadyAt" > timezone('UTC', clock_timestamp()) - ${READY_TTL_MS} * interval '1 millisecond'
  `
  if (!boot) return false

  const [usage] = await tx.$queryRaw<{ occupied: number; starting: number }[]>`
    SELECT count(*)::int AS occupied,
           count(*) FILTER (WHERE "status" IN ('RESERVED', 'BOOTING'))::int AS starting
    FROM "SessionAttempt"
    WHERE "sandboxRunnerId" = ${runner.runnerId}::uuid AND "status" <> 'ENDED'
  `
  const limit = Math.min(boot.sandboxSlots, runner.sandboxSlots ?? 1)
  return !!usage && usage.starting === 0 && usage.occupied < limit
}

export function beginRunnerDrain(runner: EnrolledRunnerBoot) {
  return prisma.$transaction(async (tx) => {
    if (!(await tryLockRunner(tx, runner.runnerId))) return false
    const result = await tx.runnerEnrollment.updateMany({
      where: {
        runnerId: runner.runnerId,
        bootId: runner.bootId,
        releaseSha256: runner.releaseSha256,
        state: { in: ['READY', 'DRAINING'] },
      },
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
      where: {
        runnerId: runner.runnerId,
        bootId: runner.bootId,
        releaseSha256: runner.releaseSha256,
        state: 'DRAINING',
      },
      data: { state: 'RETIRED' },
    })
    return result.count === 1
  })
}

/** Call after a trusted provider lookup confirms that the exact enrolled instance terminated. */
export function retireTerminatedRunner(runner: EnrolledRunnerBoot) {
  const { runnerId, bootId, instance } = runner
  if (!instance) throw new Error('No enrolled EC2 instance')
  return prisma.$transaction(async (tx) => {
    if (!(await tryLockRunner(tx, runnerId))) return false
    const retired = await tx.runnerEnrollment.updateMany({
      where: {
        runnerId,
        bootId,
        releaseSha256: runner.releaseSha256,
        ec2Account: instance.account,
        ec2Region: instance.region,
        ec2InstanceId: instance.id,
        state: { not: 'RETIRED' },
      },
      data: { state: 'RETIRED' },
    })
    if (!retired.count) return false
    await endBootAttempts(tx, runnerId, bootId, 'EC2 instance termination verified')
    return true
  })
}
