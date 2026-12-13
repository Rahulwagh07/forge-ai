import type { SandboxHandle } from '@repo/sandbox'
import { truncateToolOutput } from '@repo/agent-core'
import type { LoopStepEvent, LoopToolOutputEvent, LoopToolResultEvent } from '@repo/agent-core'
import { STORED_TOOL_OUTPUT_CHARS } from '../../constants.ts'
import { commitProgress, publishEvent, toJsonValue } from '../../runtime/events.ts'
import { log } from '../../runtime/log.ts'
import type { SessionLoopState } from './types.ts'
import { syncDiffAfterTool } from './diff-sync.ts'
import type { WorkspaceCheckpoints } from '../../sandbox/checkpoint.ts'
import type { FirecrackerStartupTiming } from '../../runtime/startup-timing.ts'

export async function recordLoopStep(
  sessionId: string,
  stepNumberOffset: number,
  event: LoopStepEvent,
  redactWriteInputs = false,
): Promise<void> {
  const stepNumber = stepNumberOffset + event.stepNumber
  const stored =
    redactWriteInputs && event.toolCalls
      ? {
          ...event,
          toolCalls: event.toolCalls.map((call) => ({
            ...call,
            input: persistedInput(call.name, call.input),
          })),
        }
      : event
  await commitProgress(sessionId, { type: 'step', step: stored, stepNumber }, (tx) =>
    tx.sessionStep.create({
      data: {
        sessionId,
        stepNumber,
        type: event.toolCalls ? 'TOOL_CALL' : 'THOUGHT',
        content: toJsonValue(sessionId, stored),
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
    checkpoints?: WorkspaceCheckpoints
    startupTiming?: FirecrackerStartupTiming
  },
  event: LoopToolResultEvent,
): Promise<void> {
  const { sessionId, stepNumberOffset, sandbox } = args
  if (event.toolName === 'commitAndOpenPR' && !event.isError) {
    args.loopState.commitRequested = true
  }
  const pending =
    args.checkpoints && ['writeFile', 'editFile'].includes(event.toolName)
      ? await args.checkpoints.capture()
      : undefined
  const storedResult = {
    ...event,
    input: args.checkpoints ? persistedInput(event.toolName, event.input) : event.input,
    output: truncateToolOutput(event.output ?? '', STORED_TOOL_OUTPUT_CHARS),
  }
  await commitProgress(
    sessionId,
    { type: 'tool_result', result: storedResult },
    async (tx) => {
      await pending?.commit(tx)
      await tx.sessionStep.create({
        data: {
          sessionId,
          stepNumber: stepNumberOffset + event.stepNumber,
          type: 'TOOL_RESULT',
          content: toJsonValue(sessionId, storedResult),
        },
      })
    },
    () => args.startupTiming?.mark('toolCommitted'),
  )
  pending?.acknowledge()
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

  if (
    !args.checkpoints &&
    ['writeFile', 'editFile', 'runCommand', 'commitAndOpenPR'].includes(event.toolName)
  ) {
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

function persistedInput(name: string, input: Record<string, unknown>) {
  return ['writeFile', 'editFile'].includes(name) ? { path: input.path } : input
}
