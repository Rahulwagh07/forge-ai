import type { SandboxHandle } from '@repo/sandbox'
import { truncateToolOutput } from '@repo/agent-core'
import type { LoopStepEvent, LoopToolOutputEvent, LoopToolResultEvent } from '@repo/agent-core'
import { STORED_TOOL_OUTPUT_CHARS } from '../../constants.ts'
import { commitProgress, publishEvent, toJsonValue } from '../../runtime/events.ts'
import { log } from '../../runtime/log.ts'
import type { SessionLoopState } from './types.ts'
import { syncDiffAfterTool } from './diff-sync.ts'

export async function recordLoopStep(
  sessionId: string,
  stepNumberOffset: number,
  event: LoopStepEvent,
): Promise<void> {
  const stepNumber = stepNumberOffset + event.stepNumber
  await commitProgress(sessionId, { type: 'step', step: event, stepNumber }, (tx) =>
    tx.sessionStep.create({
      data: {
        sessionId,
        stepNumber,
        type: event.toolCalls ? 'TOOL_CALL' : 'THOUGHT',
        content: toJsonValue(sessionId, event),
      },
    }),
  )
}

export function recordToolOutput(sessionId: string, event: LoopToolOutputEvent): void {
  publishEvent(sessionId, {
    type: 'terminal_output',
    output: event,
  }).catch((err) => log.error('failed to publish terminal output', { error: String(err) }))
}

export async function recordToolResult(
  args: {
    sessionId: string
    stepNumberOffset: number
    sandbox: SandboxHandle
    baseBranch: string
    authUrl: string
    loopState: SessionLoopState
  },
  event: LoopToolResultEvent,
): Promise<void> {
  const { sessionId, stepNumberOffset, sandbox } = args
  if (event.toolName === 'commitAndOpenPR' && !event.isError) {
    args.loopState.commitRequested = true
  }
  const storedResult = {
    ...event,
    output: truncateToolOutput(event.output ?? '', STORED_TOOL_OUTPUT_CHARS),
  }
  await commitProgress(sessionId, { type: 'tool_result', result: storedResult }, (tx) =>
    tx.sessionStep.create({
      data: {
        sessionId,
        stepNumber: stepNumberOffset + event.stepNumber,
        type: 'TOOL_RESULT',
        content: toJsonValue(sessionId, storedResult),
      },
    }),
  )
  if (event.toolName === 'finishSession' && !event.isError) {
    const reason = typeof event.input.reason === 'string' ? event.input.reason.trim() : ''
    if (reason) {
      const closing = { stepNumber: event.stepNumber, text: reason }
      const stepNumber = stepNumberOffset + event.stepNumber
      await commitProgress(sessionId, { type: 'step', step: closing, stepNumber }, (tx) =>
        tx.sessionStep.create({
          data: {
            sessionId,
            stepNumber,
            type: 'THOUGHT',
            content: toJsonValue(sessionId, closing),
          },
        }),
      )
    }
  }

  if (['writeFile', 'editFile', 'runCommand', 'commitAndOpenPR'].includes(event.toolName)) {
    args.loopState.diffRevision = await syncDiffAfterTool(
      sandbox,
      sessionId,
      args.baseBranch,
      !args.loopState.hasFetchedDiffBase,
      args.authUrl,
      args.loopState.diffRevision,
    )
    args.loopState.hasFetchedDiffBase = true
  }
}
