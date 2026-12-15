import 'server-only'
import { prisma, type SessionStatus } from '@repo/db'
import { PubSub, SESSION_QUEUE_CHANNEL } from '@repo/redis'

const EVENT_PAGE_SIZE = 50
const FALLBACK_POLL_MS = 2_000
const pubsub = new PubSub()

export function notifySessionQueue(): void {
  void pubsub.publish(SESSION_QUEUE_CHANNEL, {})
}

interface CommittedEvent {
  sequence: string
  kind: string
  payload: unknown
}

interface ReplayPage {
  activity: string | null
  savedAt: string | null
  generation: number
  failureMessage: string | null
  status: SessionStatus
  head: string
  events: CommittedEvent[]
}

type Listener = (notification?: unknown) => void
const channels = new Map<string, { listeners: Set<Listener>; close: () => void }>()
const reads = new Map<string, Promise<ReplayPage | undefined>>()

export function watchSessionStream(sessionId: string, listener: Listener) {
  let watch = channels.get(sessionId)
  if (!watch) {
    const listeners = new Set<Listener>()
    const notify = (notification?: unknown) => {
      for (const current of listeners) current(notification)
    }
    const unsubscribe = pubsub.subscribe(`session:${sessionId}:events`, notify)
    const timer = setInterval(notify, FALLBACK_POLL_MS)
    watch = {
      listeners,
      close: () => {
        clearInterval(timer)
        unsubscribe()
      },
    }
    channels.set(sessionId, watch)
  }
  watch.listeners.add(listener)
  return () => {
    if (!watch.listeners.delete(listener) || watch.listeners.size) return
    watch.close()
    channels.delete(sessionId)
  }
}

export function readSessionStreamPage(sessionId: string, userId: string, cursor: bigint) {
  const key = JSON.stringify([sessionId, userId, cursor.toString()])
  const inFlight = reads.get(key)
  if (inFlight) return inFlight
  const page = prisma.$queryRaw<ReplayPage[]>`
    SELECT s."generation", s."status", s."failureMessage", s."eventSequence"::text AS head,
      (SELECT CASE
         WHEN a."leaseExpiresAt"<=timezone('UTC',now()) THEN 'Recovering workspace'
         WHEN a."status"='CLEANING' THEN 'Cleaning up sandbox'
         WHEN a."stopRequestedAt" IS NOT NULL THEN 'Stopping'
         WHEN a."status" IN ('RESERVED','BOOTING') THEN 'Preparing sandbox'
         ELSE NULL END FROM "SessionAttempt" a
       WHERE a."sessionId"=s."id" AND a."status"<>'ENDED' LIMIT 1) AS activity,
      (SELECT to_char(c."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        FROM "WorkspaceCheckpoint" c JOIN "SessionAttempt" a ON c."attemptId"=a."id"
        WHERE a."sessionId"=s."id" AND c."status"='READY'
        ORDER BY c."eventSequence" DESC LIMIT 1) AS "savedAt",
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'sequence', e."sequence"::text, 'kind', e."kind", 'payload', e."payload"
        ) ORDER BY e."sequence")
        FROM (
          SELECT "sequence", "kind", "payload" FROM "SessionEvent"
          WHERE "sessionId" = s."id" AND "sequence" > ${cursor}
          ORDER BY "sequence" LIMIT ${EVENT_PAGE_SIZE}
        ) e
      ), '[]'::jsonb) AS events
    FROM "Session" s
    JOIN "Repo" r ON r."id" = s."repoId"
    JOIN "GithubInstallation" i ON i."id" = r."installationId"
    WHERE s."id" = ${sessionId} AND s."userId" = ${userId} AND i."userId" = ${userId}
      AND i."revokedAt" IS NULL AND r."removedAt" IS NULL
  `
    .then(([result]) => result)
    .finally(() => reads.delete(key))
  reads.set(key, page)
  return page
}

export function replayPayload(event: CommittedEvent): unknown {
  switch (event.kind) {
    case 'stream':
      return event.payload
    case 'queued':
      return { type: 'status', status: 'QUEUED' }
    case 'attempt_started':
      return { type: 'status', status: 'RUNNING' }
    case 'queue_cancelled':
      return { type: 'status', status: 'AWAITING_INPUT' }
    default:
      return { type: 'cursor' }
  }
}
