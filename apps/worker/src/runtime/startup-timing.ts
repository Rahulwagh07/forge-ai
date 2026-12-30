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

export function startFirecrackerTiming(sessionId: string, claimStarted: number) {
  const trace = process.env.FORGE_TRACE_STARTUP === '1'
  const marks: Partial<Record<Mark, number>> = { claimStarted, claimed: startupNow() }
  let sizes: { archiveBytes: number; transferBytes: number } | undefined
  function mark(stage: Mark, time = startupNow()) {
    if (marks.resultPublished !== undefined || marks[stage] !== undefined) return
    marks[stage] = time
    if (stage === 'loopReady') {
      log.info('agent loop ready', { sessionId, durationMs: time - claimStarted })
    }
    if (stage === 'guestReady' && marks.bootStarted !== undefined) {
      log.info('firecracker guest ready', { sessionId, durationMs: time - marks.bootStarted })
    }
  }
  return {
    mark,
    prepare(stage: FirecrackerPrepareMark, bytes?: typeof sizes) {
      sizes ??= bytes
      mark(stage)
    },
    finish() {
      if (marks.resultPublished !== undefined) return
      mark('resultPublished')
      if (trace) log.info('firecracker startup timing', { sessionId, marks, ...sizes })
    },
  }
}

export type FirecrackerStartupTiming = ReturnType<typeof startFirecrackerTiming>
