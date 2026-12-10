import { isAttemptStopped } from '../runtime/attempt.ts'
import type { SandboxHandle } from '@repo/sandbox'
import { touchSandbox, type ManagedSandbox } from '../sandbox/manager.ts'
import { publishEvent } from '../runtime/events.ts'
import { log } from '../runtime/log.ts'
import { finalizeStoppedSession, pushAndNotify } from './finalize.ts'

const STOP_POLL_INTERVAL_MS = 1_000

export function startStopPolling(sessionId: string, controller: AbortController): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  async function poll() {
    try {
      if (await isAttemptStopped(sessionId)) controller.abort()
    } catch {
      controller.abort()
    } finally {
      if (!stopped && !controller.signal.aborted) {
        timer = setTimeout(() => void poll(), STOP_POLL_INTERVAL_MS)
        timer.unref()
      }
    }
  }
  void poll()
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}
// save whatever the agent already did, keep the sandbox, and pause.
export async function finalizeStopped(opts: {
  sessionId: string
  askMode: boolean
  sandbox?: SandboxHandle
  managedSandbox?: ManagedSandbox
  branchName: string
  authUrl: string
}): Promise<void> {
  const { sessionId, askMode, sandbox, managedSandbox, branchName, authUrl } = opts
  if (!askMode && sandbox) {
    await pushAndNotify(sandbox, sessionId, branchName, authUrl).catch((error) =>
      log.warn('failed to push branch on stop', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
  }
  await finalizeStoppedSession(sessionId)
  await publishEvent(sessionId, {
    type: 'status',
    status: 'AWAITING_INPUT',
    error: 'Stopped by user',
  })
  touchSandbox(managedSandbox)
  log.info('session stopped by user', { sessionId })
}
