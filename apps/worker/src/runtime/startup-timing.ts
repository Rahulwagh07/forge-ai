import type { FirecrackerPrepareMark } from '@repo/sandbox'
import { log } from './log.ts'

type Mark =
  | FirecrackerPrepareMark
  | 'claimStarted'
  | 'claimed'
  | 'sessionCreated'
  | 'sessionLoaded'
  | 'runningCommitted'
  | 'githubAuthStarted'
  | 'githubAuthFinished'
  | 'workspaceCommitted'
  | 'historyLoaded'
  | 'repoContextLoaded'
  | 'loopReady'
  | 'modelStarted'
  | 'modelFinished'
  | 'toolStarted'
  | 'toolFinished'
  | 'toolCommitted'
  | 'resultPublished'

export const startupNow = () => performance.timeOrigin + performance.now()

/** Opt-in same-host timestamps. The log contains only timing marks, byte counts and session identity. */
export function startFirecrackerTiming(sessionId: string, claimStarted: number) {
  if (process.env.FORGE_TRACE_STARTUP !== '1') return undefined
  const marks: Partial<Record<Mark, number>> = { claimStarted, claimed: startupNow() }
  let archiveBytes: number | undefined
  let transferBytes: number | undefined
  let complete = false
  return {
    mark(stage: Mark, time = startupNow()) {
      if (!complete) marks[stage] ??= time
    },
    prepare(
      stage: FirecrackerPrepareMark,
      sizes?: { archiveBytes: number; transferBytes: number },
    ) {
      if (complete) return
      const timestamp = (marks[stage] ??= startupNow())
      if (stage === 'guestReady' && marks.bootStarted !== undefined) {
        log.info('firecracker guest ready', {
          sessionId,
          durationMs: timestamp - marks.bootStarted,
        })
      }
      if (sizes) {
        archiveBytes = sizes.archiveBytes
        transferBytes = sizes.transferBytes
      }
    },
    finish() {
      if (complete) return
      complete = true
      marks.resultPublished = startupNow()
      log.info('firecracker startup timing', { sessionId, marks, archiveBytes, transferBytes })
    },
  }
}

export type FirecrackerStartupTiming = NonNullable<ReturnType<typeof startFirecrackerTiming>>
