import type { SandboxHandle } from '@repo/sandbox'
import type { LoopResult } from '@repo/agent-core'
import type { DiffRevision } from './diff-sync.ts'
import type { WorkspaceCheckpoints } from '../../sandbox/checkpoint.ts'
import type { FirecrackerStartupTiming } from '../../runtime/startup-timing.ts'

export interface AgentLoopContext {
  modelRoute: string | null
  sessionId: string
  prompt: string
  askMode: boolean
  baseBranch: string
  sandbox: SandboxHandle
  authUrl: string
  signal: AbortSignal
  checkpoints?: WorkspaceCheckpoints
  timing?: FirecrackerStartupTiming
}

export interface AgentLoopOutcome {
  result: LoopResult
  commitRequested: boolean
}

export interface SessionLoopState {
  commitRequested: boolean
  hasFetchedDiffBase: boolean
  diffRevision?: DiffRevision
  latestStepNumber: number
  forceCompactionRequested: boolean
}
