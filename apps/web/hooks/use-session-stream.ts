'use client'

import { useEffect, useRef } from 'react'
import type {
  WorkspaceStatus,
  ChatItem,
  DiffFileMeta,
  PullRequestInfo,
  SessionEvent,
  SessionStatus,
  TerminalChunk,
  ToolCallData,
} from '@/lib/types'
import { cleanPrTitle } from '@/lib/session-chat'
import { stripChannelMarkers } from '@/lib/model-text'
import { parsePullRequestUrl } from '@/lib/pull-request'
import { sessionStreamUrl } from '@/lib/api'
import { ERROR_PREVIEW_LENGTH } from '@/lib/constants'

interface SessionStreamHandlers {
  setWorkspace: (status: WorkspaceStatus) => void
  setDisconnected: (value: boolean) => void
  setFailure: (message: string | null) => void
  setStatus: (status: SessionStatus) => void
  setIsThinking: (thinking: boolean) => void
  setItems: (updater: (previous: ChatItem[]) => ChatItem[]) => void
  setChunks: (updater: (previous: TerminalChunk[]) => TerminalChunk[]) => void
  setDiffFiles: (files: DiffFileMeta[]) => void
  setBranchName: (branch: string | null | undefined) => void
  setPr: (pr: PullRequestInfo | undefined) => void
  branchName: string | null | undefined
  genId: () => string
}

export function useSessionStream(
  sessionId: string,
  initialCursor: string,
  handlers: SessionStreamHandlers,
  reconnectKey = 0,
): void {
  const replay = useRef({ sessionId, initialCursor, cursor: initialCursor, committedStep: -1 })
  useEffect(() => {
    if (replay.current.sessionId !== sessionId || replay.current.initialCursor !== initialCursor) {
      replay.current = { sessionId, initialCursor, cursor: initialCursor, committedStep: -1 }
    }
    const es = new EventSource(sessionStreamUrl(sessionId, replay.current.cursor))
    let stream: { n: number; id: string } | null = null
    const discardPartialResponse = () => {
      if (!stream) return
      const partialId = stream.id
      stream = null
      handlers.setItems((previous) => previous.filter((item) => item.id !== partialId))
    }
    const toToolItem = (call: ToolCallData): ChatItem => ({
      id: `sse-${handlers.genId()}-${call.id}`,
      role: 'tool' as const,
      kind: 'tool_call' as const,
      toolCallId: call.id,
      toolName: call.name,
      toolInput: call.input,
    })
    const handleEvent = (event: MessageEvent<string>) => {
      try {
        const data = JSON.parse(event.data) as SessionEvent
        switch (data.type) {
          case 'workspace_status':
            handlers.setWorkspace(data)
            return
          case 'init':
            discardPartialResponse()
            return
          case 'status': {
            const nextStatus = data.status
            if (nextStatus !== 'RUNNING') discardPartialResponse()
            handlers.setStatus(nextStatus)
            handlers.setFailure(nextStatus === 'FAILED' ? (data.error ?? null) : null)
            handlers.setIsThinking(nextStatus === 'RUNNING')
            // tell the sidebar so its running indicator stops
            window.dispatchEvent(
              new CustomEvent('forge:session-status', {
                detail: { sessionId, status: nextStatus },
              }),
            )
            const error = data.error ?? ''
            if ((nextStatus === 'DONE' || nextStatus === 'AWAITING_INPUT') && error) {
              handlers.setItems((previous) => [
                ...previous,
                {
                  id: `sse-${handlers.genId()}`,
                  role: 'system',
                  kind: 'status',
                  text: error.slice(0, ERROR_PREVIEW_LENGTH),
                  isError: false,
                },
              ])
            }
            return
          }
          case 'step_delta': {
            if (!data.delta) return
            const n = data.stepNumber ?? 0
            if (n <= replay.current.committedStep) return
            handlers.setIsThinking(true)
            if (!stream || stream.n !== n) {
              discardPartialResponse()
              const id = `sse-${handlers.genId()}-stream-${n}`
              stream = { n, id }
              const text = data.delta
              handlers.setItems((previous) => [
                ...previous,
                {
                  id,
                  role: 'assistant' as const,
                  kind: 'thought' as const,
                  isThinking: false,
                  stepNumber: n,
                  createdAt: new Date().toISOString(),
                  text,
                },
              ])
            } else {
              const delta = data.delta
              const id = stream.id
              handlers.setItems((previous) =>
                previous.map((item) =>
                  item.id === id ? { ...item, text: `${item.text ?? ''}${delta}` } : item,
                ),
              )
            }
            return
          }
          case 'step': {
            handlers.setIsThinking(true)
            const step = data.step
            if (!step) return
            if (data.stepNumber !== undefined) {
              replay.current.committedStep = Math.max(replay.current.committedStep, data.stepNumber)
            }
            if (stream && stream.n === data.stepNumber) {
              const provisional = stream.id
              stream = null
              const finalText = stripChannelMarkers(step.text ?? '')
              const toolCalls = step.toolCalls ?? []
              handlers.setItems((previous) => [
                ...previous
                  .map((item) =>
                    item.id === provisional
                      ? {
                          ...item,
                          ...(typeof step.text === 'string' ? { text: finalText } : {}),
                          isThinking: false,
                          durationMs: step.durationMs,
                        }
                      : item,
                  )
                  .filter((item) => item.id !== provisional || Boolean(item.text?.trim())),
                ...toolCalls.map(toToolItem),
              ])
              return
            }
            const text = stripChannelMarkers(step.text ?? '')
            handlers.setItems((previous) => [
              ...previous,
              ...(text.trim()
                ? [
                    {
                      id: `sse-${handlers.genId()}-thought`,
                      role: 'assistant' as const,
                      kind: 'thought' as const,
                      isThinking: false,
                      durationMs: step.durationMs,
                      createdAt: new Date().toISOString(),
                      text,
                    },
                  ]
                : []),
              ...(step.toolCalls ?? []).map(toToolItem),
            ])
            return
          }
          case 'tool_result': {
            const result = data.result
            if (!result) return
            handlers.setItems((previous) => [
              ...previous,
              {
                id: `sse-${handlers.genId()}-result`,
                role: 'tool',
                kind: 'tool_result',
                toolCallId: result.toolCallId,
                toolName: result.toolName,
                toolInput: result.input,
                toolOutput: result.output ?? '',
                isError: result.isError,
                durationMs: result.durationMs,
              },
            ])
            return
          }
          case 'terminal_output': {
            const output = data.output
            if (output?.toolCallId && output.data)
              handlers.setChunks((previous) => [
                ...previous,
                {
                  toolCallId: output.toolCallId!,
                  stream: output.stream ?? 'stdout',
                  data: output.data!,
                },
              ])
            return
          }
          case 'diff':
            handlers.setDiffFiles(data.files)
            return
          case 'branch_pushed':
            if (data.branch) handlers.setBranchName(data.branch)
            return
          case 'compaction':
            handlers.setItems((previous) => [
              ...previous,
              {
                id: `sse-${handlers.genId()}-compaction`,
                role: 'system',
                kind: 'status',
                text:
                  data.compacted === false
                    ? 'Nothing new to compact'
                    : 'Context compacted, continuing with summary',
              },
            ])
            return
          case 'pr_created': {
            const nextPr: PullRequestInfo = {
              url: data.prUrl,
              branch: data.branch ?? handlers.branchName,
              title: data.title ? cleanPrTitle(data.title) : undefined,
              ...parsePullRequestUrl(data.prUrl),
              state: 'open',
              files: data.files,
              additions: data.additions,
              deletions: data.deletions,
            }
            handlers.setPr(nextPr)
            handlers.setItems((previous) => [
              ...previous,
              {
                id: `sse-${handlers.genId()}-pr`,
                role: 'system',
                kind: 'pr_created',
                text: 'Pull request created',
                pr: nextPr,
              },
            ])
            return
          }
        }
      } catch {
        // Ignore malformed events
      }
    }
    es.onopen = () => handlers.setDisconnected(false)
    es.onerror = () => handlers.setDisconnected(true)
    es.onmessage = handleEvent
    es.addEventListener('committed', (event: MessageEvent<string>) => {
      const cursor = event.lastEventId
      if (!/^\d{1,19}$/.test(cursor) || BigInt(cursor) <= BigInt(replay.current.cursor)) return
      replay.current.cursor = cursor
      handleEvent(event)
    })
    es.addEventListener('resync', () => {
      es.close()
      window.location.reload()
    })
    return () => {
      es.close()
      discardPartialResponse()
    }
    // reconnectKey lets callers reopen the stream (e.g. after a follow-up on a
    // completed session that the worker has requeued)
  }, [sessionId, initialCursor, reconnectKey])
}
