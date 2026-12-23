'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { HugeiconsIcon } from '@hugeicons/react'
import { PanelLeftIcon } from '@hugeicons/core-free-icons'
import { ScrollArea } from '@/components/ui/scroll-area'
import { ActivityFeed } from '@/components/workspace/chat/activity-feed'
import { describeToolCall } from '@/lib/session-chat'
import { Sheet, SheetTitle, SheetContent, SheetTrigger } from '@/components/ui/sheet'
import { AgentDock } from '@/components/workspace/panels/agent-dock'
import { Composer } from '@/components/workspace/chat/composer'
import { initialChatItems, toTerminalEntries, withToolResults } from '@/lib/session-chat'
import { useSessionStream } from '@/hooks/use-session-stream'
import { sendSteering, stopSession, wakeSession } from '@/lib/api'
import { parsePullRequestUrl, type PrState } from '@/lib/pull-request'
import {
  DOCK_WIDTH_DEFAULT,
  DOCK_WIDTH_MAX,
  DOCK_WIDTH_MIN,
  TITLE_MAX_LENGTH,
  TITLE_TRUNCATE_LENGTH,
} from '@/lib/constants'
import type {
  WorkspaceStatus,
  ChatItem,
  DiffFileMeta,
  PullRequestInfo,
  SessionStatus,
  StoredStep,
  TerminalChunk,
} from '@/lib/types'

export function WorkspaceLayout({
  sessionId,
  initialBefore,
  initialSteps,
  initialCursor,
  initialStatus,
  initialFailure,
  modelLabel,
  initialPrompt,
  mode,
  initialBranchName,
  initialPrUrl,
  initialPrState,
  initialDiffFiles,
}: {
  sessionId: string
  initialBefore: string | null
  initialSteps: StoredStep[]
  initialCursor: string
  initialFailure: string | null
  modelLabel: string
  initialStatus: string
  initialPrompt?: string
  mode?: string
  initialBranchName?: string | null
  initialPrUrl?: string | null
  initialPrState?: PrState
  initialDiffFiles: DiffFileMeta[]
}) {
  const isAsk = (mode ?? 'AGENT') === 'ASK'
  const normalizedPrompt = initialPrompt?.trim().replace(/\s+/g, ' ')
  const fallbackTitle = normalizedPrompt
    ? normalizedPrompt.length > TITLE_MAX_LENGTH
      ? `${normalizedPrompt.slice(0, TITLE_TRUNCATE_LENGTH)}...`
      : normalizedPrompt
    : 'Agent changes'
  const initialPr = initialPrUrl
    ? {
        url: initialPrUrl,
        branch: initialBranchName,
        title: fallbackTitle,
        ...parsePullRequestUrl(initialPrUrl),
        state: initialPrState,
      }
    : undefined
  const initialItems = useMemo(
    () => initialChatItems(initialSteps, initialPrompt, initialPr),
    [initialSteps, initialPrompt, initialPrUrl, initialBranchName],
  )
  const [items, setItems] = useState<ChatItem[]>(initialItems)
  const [workspace, setWorkspace] = useState<WorkspaceStatus>({ activity: null, savedAt: null })
  const [disconnected, setDisconnected] = useState(false)
  const [mobile, setMobile] = useState(false)
  const [before, setBefore] = useState(initialBefore)
  const [loading, setLoading] = useState(false)
  const [historyError, setHistoryError] = useState(false)
  const [failure, setFailure] = useState(initialFailure)
  const [status, setStatus] = useState<SessionStatus>(initialStatus as SessionStatus)
  const [isThinking, setIsThinking] = useState(initialStatus === 'RUNNING')
  const [chunks, setChunks] = useState<TerminalChunk[]>([])
  const [diffFiles, setDiffFiles] = useState<DiffFileMeta[]>(initialDiffFiles)
  const [branchName, setBranchName] = useState(initialBranchName)
  const [pr, setPr] = useState<PullRequestInfo | undefined>(initialPr)
  const [dockWidth, setDockWidth] = useState(DOCK_WIDTH_DEFAULT)
  const [dockOpen, setDockOpen] = useState(true)
  const layoutRef = useRef<HTMLDivElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const [showJump, setShowJump] = useState(false)
  const resizingRef = useRef(false)
  const idRef = useRef(0)
  const genId = () => `${Date.now()}-${idRef.current++}`
  const [streamReconnect, setStreamReconnect] = useState(0)

  useEffect(() => {
    setItems(initialItems)
    setStatus(initialStatus as SessionStatus)
  }, [initialItems, initialStatus])

  useSessionStream(
    sessionId,
    initialCursor,
    {
      setDisconnected,
      setFailure,
      setWorkspace,
      setStatus,
      setIsThinking,
      setItems,
      setChunks,
      setDiffFiles,
      setBranchName,
      setPr,
      branchName,
      genId,
    },
    streamReconnect,
  )

  useEffect(() => {
    const move = (event: PointerEvent) => {
      if (!resizingRef.current) return
      const bounds = layoutRef.current?.getBoundingClientRect()
      if (!bounds) return
      const next = ((bounds.right - event.clientX) / bounds.width) * 100
      setDockWidth(Math.min(DOCK_WIDTH_MAX, Math.max(DOCK_WIDTH_MIN, next)))
    }
    const stop = () => {
      resizingRef.current = false
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stop)
    }
  }, [])

  const chatItems = useMemo(() => {
    const result = withToolResults(items)
    if (pr && !result.some((item) => item.kind === 'pr_created'))
      result.push({
        id: 'pr-latest',
        role: 'system',
        kind: 'pr_created',
        text: 'Pull request created',
        pr,
      })
    return result
  }, [items, pr])
  const terminalEntries = useMemo(() => toTerminalEntries(chatItems, chunks), [chatItems, chunks])
  const fileCount = diffFiles.length
  const waitingOnUser = status === 'AWAITING_INPUT' || status === 'PAUSED'
  const currentAction = useMemo(() => {
    for (let i = chatItems.length - 1; i >= 0; i -= 1) {
      const item = chatItems[i]
      if (item?.kind === 'tool_call') return describeToolCall(item)
      if (item?.role === 'assistant' || item?.role === 'user') break
    }
    return undefined
  }, [chatItems])

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const onScroll = () => {
      const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80
      stickRef.current = near
      setShowJump(!near)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [])

  useEffect(() => {
    if (stickRef.current) bottomRef.current?.scrollIntoView({ behavior: 'auto' })
  }, [chatItems])

  async function older() {
    if (loading || !before) return
    setLoading(true)
    try {
      const response = await fetch(
        '/api/sessions/' +
          encodeURIComponent(sessionId) +
          '/history?before=' +
          encodeURIComponent(before),
      )
      if (!response.ok) throw new Error()
      const page = (await response.json()) as { before: string | null; steps: StoredStep[] }
      const earlier = initialChatItems(page.steps).map((item) => ({
        ...item,
        id: before + item.id,
      }))
      stickRef.current = false
      const viewport = viewportRef.current
      const height = viewport?.scrollHeight ?? 0
      const top = viewport?.scrollTop ?? 0
      setItems((previous) =>
        initialPrompt
          ? [...previous.slice(0, 1), ...earlier, ...previous.slice(1)]
          : [...earlier, ...previous],
      )
      setBefore(page.before)
      setHistoryError(false)
      requestAnimationFrame(() => {
        if (viewport) viewport.scrollTop = top + viewport.scrollHeight - height
      })
    } catch {
      setHistoryError(true)
    } finally {
      setLoading(false)
    }
  }
  const history = before ? (
    <button
      className="mx-auto block rounded p-2 text-xs underline"
      disabled={loading}
      onClick={older}
    >
      {loading
        ? 'Loading history…'
        : historyError
          ? 'Retry loading history'
          : 'Load earlier messages'}
    </button>
  ) : null
  const label =
    status === 'FAILED'
      ? null
      : disconnected
        ? 'Reconnecting to live updates…'
        : (workspace.activity ??
          (status === 'QUEUED'
            ? 'Queued'
            : status === 'RUNNING'
              ? 'Running'
              : status === 'PAUSED'
                ? 'Paused'
                : null))
  const sessionMeta = (
    <span
      className="flex min-w-0 items-center gap-2 px-1.5 py-0.5 text-xs text-muted-foreground"
      role="status"
      title={modelLabel}
    >
      <span className="min-w-0 truncate font-medium">{modelLabel}</span>
      {label ? <span className="shrink-0">{label}</span> : null}
    </span>
  )
  const progress = (
    <div className="flex items-center gap-3 px-4 text-xs text-muted-foreground">
      {workspace.savedAt ? (
        <time dateTime={workspace.savedAt}>
          Checkpoint saved {new Date(workspace.savedAt).toLocaleTimeString()}
        </time>
      ) : null}
      {!isAsk ? (
        <Sheet open={mobile} onOpenChange={setMobile}>
          <SheetTrigger className="ml-auto rounded p-2 underline lg:hidden">
            Workspace ({fileCount})
          </SheetTrigger>
          <SheetContent showCloseButton={false} className="data-[side=right]:w-full">
            <SheetTitle className="sr-only">Workspace</SheetTitle>
            <AgentDock
              entries={terminalEntries}
              sessionId={sessionId}
              diffFiles={diffFiles}
              fileCount={fileCount}
              onClose={() => setMobile(false)}
            />
          </SheetContent>
        </Sheet>
      ) : null}
    </div>
  )
  const failureBanner =
    status === 'FAILED' ? (
      <div
        role="alert"
        className="mb-3 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger"
      >
        <p className="font-medium">Session failed · {modelLabel}</p>
        <p>{failure || 'The session stopped before completion. Please retry.'}</p>
        <a href="/" className="mt-1 inline-block underline">
          Start a new session
        </a>
      </div>
    ) : null
  async function handleSend(message: string) {
    setItems((previous) => [
      ...previous,
      {
        id: `local-${genId()}`,
        role: 'user',
        kind: 'steering',
        text: message,
        createdAt: new Date().toISOString(),
      },
    ])
    setIsThinking(true)
    try {
      await sendSteering(sessionId, message)
      // A follow-up on a completed session requeues it; reopen the SSE stream
      // so the resumed run's events show up live
      if (status === 'DONE' || status === 'FAILED') {
        setStatus('QUEUED')
        setStreamReconnect((k) => k + 1)
      }
    } catch (error) {
      setIsThinking(false)
      throw error
    }
  }

  async function handleStop() {
    const result = await stopSession(sessionId).catch(() => null)
    if (result?.status === 'AWAITING_INPUT') {
      setStatus('AWAITING_INPUT')
      setIsThinking(false)
    }
  }

  async function handleWake() {
    const result = await wakeSession(sessionId)
    if (!result.queued) return
    setStatus('QUEUED')
    setStreamReconnect((k) => k + 1)
  }

  if (isAsk) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {progress}
        <div ref={viewportRef} className="min-h-0 flex-1 overflow-y-auto">
          {history}
          <ActivityFeed
            items={chatItems}
            showThinking={isThinking}
            currentAction={currentAction}
            waitingOnUser={waitingOnUser}
            onWake={handleWake}
          />
          <div ref={bottomRef} />
        </div>
        <div className="shrink-0 pb-3">
          <div className="mx-auto w-full max-w-3xl px-4">
            {failureBanner}
            <Composer
              status={status}
              onSend={handleSend}
              onStop={handleStop}
              controls={sessionMeta}
              allowCompleted
              autoFocus
              placeholder="Ask a question"
            />
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div ref={layoutRef} className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {progress}
          {!dockOpen ? (
            <button
              type="button"
              onClick={() => setDockOpen(true)}
              className="absolute right-3 top-3 z-10 hidden rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground lg:block"
              aria-label="Open terminal"
              title="Open terminal"
            >
              <HugeiconsIcon icon={PanelLeftIcon} size={16} />
            </button>
          ) : null}
          <ScrollArea className="min-h-0 flex-1 chat-scroll" viewportRef={viewportRef}>
            {history}
            <ActivityFeed
              items={chatItems}
              showThinking={isThinking}
              currentAction={currentAction}
              waitingOnUser={waitingOnUser}
              onWake={handleWake}
            />
            <div ref={bottomRef} />
          </ScrollArea>
          {showJump ? (
            <button
              type="button"
              onClick={() => {
                stickRef.current = true
                setShowJump(false)
                bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
              }}
              className="absolute bottom-24 left-1/2 z-10 -translate-x-1/2 rounded-full border bg-background px-3 py-1 text-[13px] shadow-md hover:bg-muted"
            >
              Jump to latest ↓
            </button>
          ) : null}
          <div className="shrink-0 pb-3">
            <div className="mx-auto w-full max-w-3xl px-4">
              {failureBanner}
              <Composer
                status={status}
                onSend={handleSend}
                onStop={handleStop}
                controls={sessionMeta}
                allowCompleted
                autoFocus
              />
            </div>
          </div>
        </div>
        {dockOpen ? (
          <>
            <div
              className="hidden w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-primary/30 lg:block"
              onPointerDown={() => {
                resizingRef.current = true
              }}
              aria-label="Resize terminal panel"
            />
            <div
              className="hidden min-h-0 w-full flex-col lg:flex lg:h-full lg:w-(--dock-width)"
              style={{ '--dock-width': `${dockWidth}%` } as React.CSSProperties}
            >
              <AgentDock
                entries={terminalEntries}
                sessionId={sessionId}
                diffFiles={diffFiles}
                fileCount={fileCount}
                onClose={() => setDockOpen(false)}
              />
            </div>
          </>
        ) : null}
      </div>
    </div>
  )
}
