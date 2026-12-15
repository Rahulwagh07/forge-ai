import { NextRequest, NextResponse } from 'next/server'
import type { SessionStatus } from '@repo/db'
import { requireOwnedSession, requireUser } from '@/lib/auth-guards'
import { SSE_KEEPALIVE_MS } from '@/lib/constants'
import { log } from '@/lib/log'
import { readSessionStreamPage, replayPayload, watchSessionStream } from '@/lib/session-stream'
import { parseParams } from '@/lib/validation'
import { idParamSchema } from '@/lib/schemas/common'

const STREAM_AUTHORIZATION_MAX_AGE_MS = 60_000
const MAX_CURSOR = 9_223_372_036_854_775_807n
const MAX_BUFFER_BYTES = 1024 * 1024
const MAX_PENDING_LIVE_BYTES = 64 * 1024

function isStatus(payload: unknown): payload is { type: 'status'; status: SessionStatus } {
  return Boolean(
    payload &&
    typeof payload === 'object' &&
    'type' in payload &&
    payload.type === 'status' &&
    'status' in payload,
  )
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id: sessionId } = await params
  const parsed = parseParams({ id: sessionId }, idParamSchema)
  if ('error' in parsed) return parsed.error

  const user = await requireUser('session-stream')
  if ('error' in user) return user.error
  const userId = user.data.userId
  const owned = await requireOwnedSession(sessionId, userId, { id: true })
  if ('error' in owned) return owned.error

  const rawCursor =
    request.headers.get('last-event-id') || request.nextUrl.searchParams.get('cursor') || '0'
  if (!/^\d{1,19}$/.test(rawCursor) || BigInt(rawCursor) > MAX_CURSOR) {
    return NextResponse.json({ error: 'Invalid stream cursor' }, { status: 400 })
  }
  let cursor = BigInt(rawCursor)
  const encoder = new TextEncoder()
  let closeStream: (() => void) | undefined

  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        let closed = false
        let reading = false
        let dirty = false
        let generation: number | undefined
        let lastStatus: SessionStatus | undefined
        let heartbeat: ReturnType<typeof setInterval> | undefined
        let authorizationExpiry: ReturnType<typeof setTimeout> | undefined
        let unsubscribe: (() => void) | undefined
        let pendingLive: { generation: number; frame: Uint8Array }[] = []
        let pendingBytes = 0

        const close = () => {
          if (closed) return
          closed = true
          request.signal.removeEventListener('abort', close)
          if (heartbeat) clearInterval(heartbeat)
          if (authorizationExpiry) clearTimeout(authorizationExpiry)
          unsubscribe?.()
          pendingLive = []
          try {
            controller.close()
          } catch {
            /* already cancelled */
          }
        }
        closeStream = close

        const send = (frame: Uint8Array) => {
          if (closed) return false
          if (frame.byteLength > MAX_BUFFER_BYTES || (controller.desiredSize ?? 0) <= 0) {
            close()
            return false
          }
          controller.enqueue(frame)
          return true
        }
        const dataFrame = (payload: unknown) =>
          encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)
        const resync = () => {
          send(encoder.encode('event: resync\ndata: {}\n\n'))
          close()
        }
        let lastActivity = ''
        const refresh = async () => {
          dirty = true
          if (closed || reading) return
          reading = true
          try {
            while (dirty && !closed) {
              dirty = false
              const page = await readSessionStreamPage(sessionId, userId, cursor)
              if (!page || closed) {
                close()
                return
              }
              const head = BigInt(page.head)
              if (cursor > head || (!page.events.length && cursor < head)) {
                resync()
                return
              }
              for (const row of page.events) {
                const payload = replayPayload(row)
                const frame = encoder.encode(
                  `id: ${row.sequence}\nevent: committed\ndata: ${JSON.stringify(payload)}\n\n`,
                )
                if (BigInt(row.sequence) !== cursor + 1n || frame.byteLength > MAX_BUFFER_BYTES) {
                  resync()
                  return
                }
                if (!send(frame)) return
                cursor = BigInt(row.sequence)
                if (isStatus(payload)) lastStatus = payload.status
              }
              if (cursor < head) {
                dirty = true
                continue
              }
              const activity = JSON.stringify({
                type: 'workspace_status',
                activity: page.activity,
                savedAt: page.savedAt,
              })
              if (lastActivity !== activity) {
                if (!send(encoder.encode('data: ' + activity + '\n\n'))) return
                lastActivity = activity
              }
              generation = page.generation
              if (lastStatus !== page.status) {
                if (
                  !send(
                    dataFrame({
                      type: 'status',
                      status: page.status,
                      error: page.status === 'FAILED' ? page.failureMessage : undefined,
                    }),
                  )
                )
                  return
                lastStatus = page.status
              }
            }
            for (const live of pendingLive) {
              if (live.generation === generation && lastStatus === 'RUNNING' && !send(live.frame)) {
                return
              }
            }
            pendingLive = []
            pendingBytes = 0
          } catch {
            log.warn('session replay read failed', { sessionId })
          } finally {
            reading = false
          }
        }

        send(dataFrame({ type: 'init', session: { id: sessionId } }))
        unsubscribe = watchSessionStream(sessionId, (notice) => {
          if (
            !notice ||
            typeof notice !== 'object' ||
            !('type' in notice) ||
            notice.type === 'committed'
          ) {
            void refresh()
            return
          }
          if (
            notice.type !== 'live' ||
            !('generation' in notice) ||
            typeof notice.generation !== 'number' ||
            !('payload' in notice)
          ) {
            return
          }
          if (generation !== undefined && notice.generation < generation) return
          const frame = dataFrame(notice.payload)
          if (!reading && notice.generation === generation && lastStatus === 'RUNNING') {
            send(frame)
            return
          }
          if (pendingBytes + frame.byteLength > MAX_PENDING_LIVE_BYTES) return
          pendingLive.push({ generation: notice.generation, frame })
          pendingBytes += frame.byteLength
        })
        heartbeat = setInterval(() => send(encoder.encode(': keep-alive\n\n')), SSE_KEEPALIVE_MS)
        authorizationExpiry = setTimeout(close, STREAM_AUTHORIZATION_MAX_AGE_MS)
        request.signal.addEventListener('abort', close, { once: true })
        if (request.signal.aborted) close()
        else void refresh()
      },
      cancel() {
        closeStream?.()
      },
    },
    { highWaterMark: MAX_BUFFER_BYTES, size: (frame) => frame.byteLength },
  )

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  })
}
