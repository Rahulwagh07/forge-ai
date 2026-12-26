import { appendSessionEvent } from './session-attempts'
import { prisma } from './db'
import type { Prisma } from './generated/prisma/client'

export interface EnrolledRunnerBoot {
  runnerId: string
  bootId: string
  releaseSha256: string
  endpoint?: string
  instance?: { account: string; region: string; id: string }
  sandboxSlots?: number
}

const READY_TTL_MS = 12_000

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
export function recordRunnerReady(runner: EnrolledRunnerBoot) {
  const { runnerId, bootId, releaseSha256, endpoint, instance, sandboxSlots = 1 } = runner
  return prisma.$transaction(async (tx) => {
    if (!(await tryLockRunner(tx, runnerId))) return false
    if (instance) {
      const stale = await tx.runnerEnrollment.findMany({
        where: {
          ec2Account: instance.account,
          ec2Region: instance.region,
          ec2InstanceId: instance.id,
          state: { not: 'RETIRED' },
          NOT: { runnerId, bootId },
        },
        select: { runnerId: true, bootId: true },
      })
      for (const old of stale) {
        await tx.runnerEnrollment.updateMany({
          where: {
            runnerId: old.runnerId,
            bootId: old.bootId,
            state: { not: 'RETIRED' },
          },
          data: { state: 'RETIRED' },
        })
        await endBootAttempts(
          tx,
          old.runnerId,
          old.bootId,
          'Runner host rebooted; previous boot superseded',
        )
      }
    }
    const updated = await tx.$executeRaw`
      INSERT INTO "RunnerEnrollment" ("runnerId", "bootId", "releaseSha256", "state", "lastReadyAt", "endpoint", "ec2Account", "ec2Region", "ec2InstanceId", "sandboxSlots")
      SELECT ${runnerId}::uuid, ${bootId}::uuid, ${releaseSha256}, 'READY', timezone('UTC', clock_timestamp()),
        ${endpoint ?? null}, ${instance?.account ?? null}, ${instance?.region ?? null}, ${instance?.id ?? null}, ${sandboxSlots}::integer
      WHERE NOT EXISTS (
        SELECT FROM "RunnerEnrollment" WHERE "runnerId" = ${runnerId}::uuid
          AND "bootId" <> ${bootId}::uuid AND "state" <> 'RETIRED'
      ) AND NOT EXISTS (
        SELECT FROM "SessionAttempt" WHERE "sandboxRunnerId" = ${runnerId}::uuid
          AND "sandboxBootId" <> ${bootId}::uuid AND "status" <> 'ENDED'
      )
      ON CONFLICT ("runnerId", "bootId") DO UPDATE SET "lastReadyAt" = EXCLUDED."lastReadyAt",
        "endpoint" = EXCLUDED."endpoint", "sandboxSlots" = EXCLUDED."sandboxSlots"
      WHERE "RunnerEnrollment"."state" = 'READY'
        AND "RunnerEnrollment"."releaseSha256" = EXCLUDED."releaseSha256"
        AND "RunnerEnrollment"."ec2Account" IS NOT DISTINCT FROM EXCLUDED."ec2Account"
        AND "RunnerEnrollment"."ec2Region" IS NOT DISTINCT FROM EXCLUDED."ec2Region"
        AND "RunnerEnrollment"."ec2InstanceId" IS NOT DISTINCT FROM EXCLUDED."ec2InstanceId"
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
      SELECT FROM "RunnerEnrollment" e WHERE "runnerId" = ${runner.runnerId}::uuid
        AND "bootId" = ${runner.bootId}::uuid AND "releaseSha256" = ${runner.releaseSha256}
        AND "state" = 'READY'
        AND "ec2Account" IS NOT DISTINCT FROM ${runner.instance?.account ?? null}::text
        AND "ec2Region" IS NOT DISTINCT FROM ${runner.instance?.region ?? null}::text
        AND "ec2InstanceId" IS NOT DISTINCT FROM ${runner.instance?.id ?? null}::text
        AND "endpoint" IS NOT DISTINCT FROM ${runner.endpoint ?? null}::text
        AND "lastReadyAt" > timezone('UTC', clock_timestamp()) - ${READY_TTL_MS} * interval '1 millisecond'
        AND EXISTS (
          SELECT FROM "SessionAttempt" a
          WHERE a."sandboxRunnerId" = e."runnerId" AND a."status" <> 'ENDED'
          HAVING count(*) < least(e."sandboxSlots", ${runner.sandboxSlots ?? 1}::integer)
            AND count(*) FILTER (WHERE a."status" IN ('RESERVED', 'BOOTING')) = 0
        )
    ) AS available
  `
  return row?.available === true
}

export async function readRunnerDemand() {
  const [sample] = await prisma.$queryRaw<
    {
      queueDepth: number
      eligibleOwners: number
      oldestWaitSeconds: number
      activeSandboxes: number
      reservedSlots: number
      freeSlots: number
      slotDeficit: number
    }[]
  >`
    WITH eligible AS (
      SELECT count(DISTINCT s."userId")::int AS owners,
        coalesce(greatest(0, extract(epoch FROM timezone('UTC', now()) -
          min(s."lastActiveAt")))::int, 0) AS age
      FROM "Session" s
      JOIN "Repo" r ON r."id"=s."repoId"
      JOIN "GithubInstallation" i ON i."id"=r."installationId"
      WHERE s."status"='QUEUED' AND s."publicationId" IS NULL
        AND s."nextEligibleAt"<=timezone('UTC', now())
        AND s."lastActiveAt">=timezone('UTC', now()) - interval '24 hours'
        AND i."userId"=s."userId" AND i."revokedAt" IS NULL AND r."removedAt" IS NULL
        AND NOT EXISTS (
          SELECT FROM "SessionAttempt" a JOIN "Session" active ON active."id"=a."sessionId"
          WHERE active."userId"=s."userId" AND a."status"<>'ENDED'
        )
    ), capacity AS (
      SELECT coalesce(sum(greatest(0, e."sandboxSlots" - occupied.slots)), 0)::int AS free
      FROM "RunnerEnrollment" e
      CROSS JOIN LATERAL (
        SELECT count(*) AS slots FROM "SessionAttempt" a
        WHERE a."sandboxRunnerId"=e."runnerId" AND a."status"<>'ENDED'
      ) occupied
      WHERE e."state"='READY' AND e."ec2InstanceId" IS NOT NULL
        AND e."lastReadyAt">timezone('UTC', now()) - ${READY_TTL_MS} * interval '1 millisecond'
    )
    SELECT (SELECT count(*)::int FROM "Session" WHERE "status"='QUEUED'
        AND "publicationId" IS NULL) AS "queueDepth",
      (SELECT count(*)::int FROM "SessionAttempt" WHERE "sandboxRunnerId" IS NOT NULL
        AND "status"='EXECUTING') AS "activeSandboxes",
      (SELECT count(*)::int FROM "SessionAttempt" WHERE "sandboxRunnerId" IS NOT NULL
        AND "status"<>'ENDED') AS "reservedSlots",
      eligible.owners AS "eligibleOwners", eligible.age AS "oldestWaitSeconds",
      capacity.free AS "freeSlots",
      CASE WHEN eligible.age >= 30 THEN greatest(0, eligible.owners - capacity.free)
        ELSE 0 END AS "slotDeficit"
    FROM eligible CROSS JOIN capacity
  `
  return sample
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
