import axios, { isAxiosError } from 'axios'
import { API } from './constants'

export type SessionSummary = {
  id: string
  prompt: string
  createdAt: string
  status: string
  repoFullName?: string
  pinned: boolean
  pinnedAt?: string | null
}

type RequeueResult = { sessionId: string; status: string; queued: boolean }

export class ApiError extends Error {
  status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

async function request<T>(url: string, init?: Record<string, unknown>): Promise<T> {
  try {
    const response = await axios(url, init)
    return response.data as T
  } catch (error) {
    if (isAxiosError(error)) {
      const data = error.response?.data as { error?: unknown } | undefined
      const message =
        typeof data?.error === 'string' && data.error.length > 0 ? data.error : error.message
      throw new ApiError(message, error.response?.status)
    }
    throw error
  }
}

export function sessionStreamUrl(sessionId: string, cursor: string): string {
  return `${API.sessions}/${sessionId}/stream?cursor=${encodeURIComponent(cursor)}`
}

export function createSession(
  input: {
    repoId: string
    prompt: string
    mode: 'ASK' | 'AGENT'
    modelRoute: string
    baseBranch?: string
  },
  idempotencyKey = crypto.randomUUID(),
): Promise<{ sessionId: string; status: string }> {
  return request(API.sessions, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
    data: input,
  })
}

export function listBranches(
  repoId: string,
): Promise<{ defaultBranch: string; branches: string[] }> {
  return request(`${API.repos}/${repoId}/branches`)
}

export function listSessions(): Promise<{ sessions: SessionSummary[] }> {
  return request(API.sessions)
}

export function searchSessions(q: string): Promise<{ sessions: SessionSummary[] }> {
  return request(`${API.sessions}?q=${encodeURIComponent(q)}`)
}

export function sendSteering(sessionId: string, message: string): Promise<void> {
  return request(`${API.sessions}/${sessionId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    data: { message },
  })
}

export function stopSession(sessionId: string): Promise<{ status: string }> {
  return request(`${API.sessions}/${sessionId}/stop`, { method: 'POST' })
}

export function deleteSession(sessionId: string): Promise<void> {
  return request(`${API.sessions}/${sessionId}`, { method: 'DELETE' })
}

export function pinSession(
  sessionId: string,
  pinned: boolean,
): Promise<{ sessionId: string; pinned: boolean; pinnedAt: string | null }> {
  return request(`${API.sessions}/${sessionId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    data: { pinned },
  })
}

export function wakeSession(sessionId: string): Promise<RequeueResult> {
  return request(`${API.sessions}/${sessionId}/resume`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    data: { action: 'wake' },
  })
}

export function syncRepositories(): Promise<{ synced: number; repos: string[] }> {
  return request(API.githubSync, { method: 'POST' })
}
