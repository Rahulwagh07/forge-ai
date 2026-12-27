import { prisma } from './db'
import { Prisma } from './generated/prisma/client'
import { eligibleSession, ownerHasNoAttempt } from './queue-eligibility'
import { READY_TTL_MS } from './runner-enrollment'

const SCALE_OUT_WAIT_SECONDS = 30

export async function readRunnerDemand() {
  return prisma.$transaction(
    async (tx) => {
      const queueDepth = await tx.session.count({
        where: { status: 'QUEUED', publicationId: null },
      })

      const [queue] = await tx.$queryRaw<{ eligibleOwners: number; oldestWaitSeconds: number }[]>`
        SELECT count(DISTINCT s."userId")::int AS "eligibleOwners",
               greatest(0, extract(epoch FROM timezone('UTC', now()) - min(s."lastActiveAt")))::int AS "oldestWaitSeconds"
        FROM "Session" s
        WHERE ${eligibleSession} AND ${ownerHasNoAttempt(Prisma.sql`s."userId"`)}
      `

      const [usage] = await tx.$queryRaw<{ activeSandboxes: number; reservedSlots: number }[]>`
        SELECT count(*) FILTER (WHERE "status" = 'EXECUTING')::int AS "activeSandboxes",
               count(*)::int AS "reservedSlots"
        FROM "SessionAttempt" WHERE "sandboxRunnerId" IS NOT NULL AND "status" <> 'ENDED'
      `

      const [capacity] = await tx.$queryRaw<{ freeSlots: number }[]>`
        WITH occupied AS (
          SELECT "sandboxRunnerId", count(*) AS slots FROM "SessionAttempt"
          WHERE "sandboxRunnerId" IS NOT NULL AND "status" <> 'ENDED'
          GROUP BY "sandboxRunnerId"
        )
        SELECT coalesce(sum(greatest(0, e."sandboxSlots" - coalesce(occupied.slots, 0))), 0)::int AS "freeSlots"
        FROM "RunnerEnrollment" e LEFT JOIN occupied ON occupied."sandboxRunnerId" = e."runnerId"
        WHERE e."state" = 'READY' AND e."ec2InstanceId" IS NOT NULL
          AND e."lastReadyAt" > timezone('UTC', now()) - ${READY_TTL_MS} * interval '1 millisecond'
      `

      if (!queue || !usage || !capacity) throw new Error('Incomplete runner demand sample')
      const slotDeficit =
        queue.oldestWaitSeconds >= SCALE_OUT_WAIT_SECONDS
          ? Math.max(0, queue.eligibleOwners - capacity.freeSlots)
          : 0
      return { queueDepth, ...queue, ...usage, ...capacity, slotDeficit }
    },
    { isolationLevel: 'RepeatableRead' },
  )
}
