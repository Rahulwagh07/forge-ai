'use client'
import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ModelSelect, type ModelOption } from './model-select'
import { RepoSelect } from '@/components/workspace/home/repo-select'
import { BranchSelect } from '@/components/workspace/home/branch-select'
import { Welcome } from '@/components/workspace/home/welcome'
import { Composer } from '@/components/workspace/chat/composer'
import { createSession, listBranches, syncRepositories } from '@/lib/api'
import { DEFAULT_BRANCH_LABEL, GITHUB_INSTALLATIONS_URL } from '@/lib/constants'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'

type Repo = { id: string; fullName: string; defaultBranch: string }

export function HomeChat({
  repos,
  models,
  installationId,
  userName,
}: {
  models: ModelOption[]
  repos: Repo[]
  installationId: string | null
  userName: string | null
}) {
  const router = useRouter()
  const [modelRoute, setModelRoute] = useState(models[0]!.route)
  const [mode, setMode] = useState<'ask' | 'agent'>('ask')
  const [selectedId, setSelectedId] = useState<string | null>(repos[0]?.id ?? null)
  const [infoOpen, setInfoOpen] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [branch, setBranch] = useState<string | null>(null)
  const [branches, setBranches] = useState<string[]>([])
  const [branchesLoading, setBranchesLoading] = useState(false)

  const selected = repos.find((r) => r.id === selectedId) ?? null
  const activeBranch = branch ?? selected?.defaultBranch ?? DEFAULT_BRANCH_LABEL

  useEffect(() => {
    setBranch(null)
    setBranches([])
    if (!selectedId) return
    let cancelled = false
    setBranchesLoading(true)
    listBranches(selectedId)
      .then((data) => {
        if (cancelled) return
        setBranches(data.branches)
      })
      .catch(() => {
        if (cancelled) return
        setBranches([])
      })
      .finally(() => {
        if (!cancelled) setBranchesLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedId])

  async function handleSync() {
    setSyncing(true)
    try {
      await syncRepositories()
      window.location.reload()
    } catch (error) {
      alert(error instanceof Error ? error.message : 'Sync failed')
    } finally {
      setSyncing(false)
    }
  }

  async function handleSubmit(msg: string) {
    if (!selectedId || !msg.trim()) return
    try {
      const data = await createSession({
        repoId: selectedId,
        modelRoute,
        prompt: msg.trim(),
        mode: mode.toUpperCase() as 'ASK' | 'AGENT',
        baseBranch: activeBranch,
      })
      router.push(`/sessions/${data.sessionId}`)
      router.refresh()
    } catch (error) {
      alert(error instanceof Error ? error.message : 'Failed to create session')
    }
  }

  if (repos.length === 0) {
    return (
      <div className="w-full max-w-3xl">
        <Welcome userName={userName} />
        <div className="mb-3 flex items-center justify-between">
          <div className="flex min-w-0 items-center gap-2">
            <ModelSelect models={models} value={modelRoute} onChange={setModelRoute} />
          </div>
          <div className="flex rounded-full bg-muted p-1">
            <button
              onClick={() => setMode('agent')}
              className={`rounded-full px-3 py-1 text-sm ${mode === 'agent' ? 'bg-card shadow-sm' : 'text-muted-foreground'}`}
            >
              Agent
            </button>
            <button
              onClick={() => setMode('ask')}
              className={`rounded-full px-3 py-1 text-sm ${mode === 'ask' ? 'bg-card shadow-sm' : 'text-muted-foreground'}`}
            >
              Ask
            </button>
          </div>
        </div>
        <div className="mx-auto w-full max-w-3xl">
          <Composer
            onSend={async (msg) => {
              if (!msg.trim()) return
              router.push('/connect-github')
            }}
            placeholder={
              mode === 'agent'
                ? 'Ask an agent to do the work for you'
                : 'Ask Forge questions about your code'
            }
          />
        </div>
        <div className="mt-3 flex justify-center">
          <a
            href="/connect-github"
            className="rounded-full border bg-secondary px-4 py-1.5 text-sm font-medium hover:bg-secondary/80"
          >
            Install GitHub App to connect repos
          </a>
        </div>
      </div>
    )
  }

  return (
    <div className="w-full max-w-3xl">
      <Welcome userName={userName} />
      <div className="mb-3 flex items-center justify-between">
        <div className="flex min-w-0 items-center gap-2">
          <ModelSelect models={models} value={modelRoute} onChange={setModelRoute} />
        </div>
        <div className="flex rounded-full bg-muted p-1">
          <button
            onClick={() => setMode('agent')}
            className={`rounded-full px-3 py-1 text-sm ${mode === 'agent' ? 'bg-card shadow-sm' : 'text-muted-foreground'}`}
          >
            Agent
          </button>
          <button
            onClick={() => setMode('ask')}
            className={`rounded-full px-3 py-1 text-sm ${mode === 'ask' ? 'bg-card shadow-sm' : 'text-muted-foreground'}`}
          >
            Ask
          </button>
        </div>
      </div>
      <div className="mx-auto w-full max-w-3xl">
        <Composer
          onSend={handleSubmit}
          autoFocus
          placeholder={
            mode === 'agent'
              ? 'Ask an agent to do the work for you'
              : 'Ask Forge questions about your code'
          }
        />
      </div>
      <div className="mx-auto mt-3 flex w-full max-w-3xl flex-wrap items-center justify-center gap-x-2 gap-y-1 text-sm">
        <RepoSelect
          repos={repos}
          selectedId={selectedId}
          onSelect={setSelectedId}
          onAddNew={() => setInfoOpen(true)}
        />
        <BranchSelect
          value={activeBranch}
          defaultBranch={selected?.defaultBranch ?? DEFAULT_BRANCH_LABEL}
          branches={branches}
          disabled={branchesLoading}
          onChange={setBranch}
        />
      </div>
      <Dialog open={infoOpen} onOpenChange={setInfoOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Add new repository</DialogTitle>
            <DialogDescription>
              Go to your GitHub App installation to add or remove repositories. After changing, come
              back and sync.
            </DialogDescription>
          </DialogHeader>
          <div className="min-w-0 rounded-md border bg-muted/30 p-3 text-sm">
            <div className="font-medium">Your installation</div>
            <a
              href={
                installationId
                  ? `${GITHUB_INSTALLATIONS_URL}/${installationId}`
                  : GITHUB_INSTALLATIONS_URL
              }
              target="_blank"
              rel="noreferrer"
              className="mt-1 inline-flex min-w-0 items-center gap-1 break-all text-primary underline"
            >
              {installationId
                ? `${GITHUB_INSTALLATIONS_URL}/${installationId}`
                : GITHUB_INSTALLATIONS_URL}
            </a>
            <div className="mt-2 text-muted-foreground">
              1. Open the link → 2. Under “Repository access” select repositories → 3. Save → 4.
              Click Sync below.
            </div>
          </div>
          <DialogFooter className="flex justify-between">
            <Button variant="outline" onClick={() => setInfoOpen(false)}>
              Close
            </Button>
            <Button disabled={syncing} onClick={handleSync}>
              {syncing ? 'Syncing...' : 'Sync repositories'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
