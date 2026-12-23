'use client'
import Link from 'next/link'
import { ForgeMark } from '@/components/forge-mark'
import { useEffect, useRef, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { useHotkeys } from 'react-hotkeys-hook'
import { HugeiconsIcon } from '@hugeicons/react'
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  PanelLeftIcon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { LogoutButton } from '@/components/workspace/shell/logout-button'
import { ThemeToggle } from '@/components/workspace/shell/theme-toggle'
import { SearchDialog } from '@/components/workspace/shell/search-dialog'
import { SessionActions } from '@/components/workspace/shell/session-actions'
import {
  Sidebar,
  SidebarContent,
  SidebarHeader,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarMenu,
  SidebarMenuItem,
  SidebarMenuButton,
  useSidebar,
} from '@/components/ui/sidebar'
import { deleteSession, listSessions, pinSession, type SessionSummary } from '@/lib/api'
import { UserAvatar } from '@/components/workspace/shell/user-avatar'
import { RepoAvatar } from '@/components/workspace/repo-avatar'
import { RunningRepoAvatar } from '@/components/workspace/running-repo-avatar'
import { timeAgo } from '@/lib/utils'

type SidebarUser = {
  name?: string | null
  email?: string | null
  avatarUrl?: string | null
} | null

function SidebarBody({
  user,
  sessions,
  pathname,
  onSelectSession,
  onDeleteSession,
  onTogglePin,
  onLinkNavigate,
  onOpenSearch,
  searchOpen,
  onSearchOpenChange,
  onClose,
  closeTitle,
}: {
  user: SidebarUser
  sessions: SessionSummary[]
  pathname: string
  onSelectSession: (id: string) => void
  onDeleteSession: (id: string) => void
  onTogglePin: (id: string, pinned: boolean) => void
  onLinkNavigate: () => void
  onOpenSearch: () => void
  searchOpen: boolean
  onSearchOpenChange: (open: boolean) => void
  onClose: () => void
  closeTitle: string
}) {
  const [pinnedOpen, setPinnedOpen] = useState(true)
  const [recentOpen, setRecentOpen] = useState(true)
  const pinnedSessions = sessions
    .filter((s) => s.pinned)
    .sort((a, b) => (b.pinnedAt ?? '').localeCompare(a.pinnedAt ?? ''))
  const recentSessions = sessions.filter((s) => !s.pinned)

  function renderSessions(list: SessionSummary[]) {
    return list.map((s) => {
      const isActive = pathname === `/sessions/${s.id}`
      return (
        <SidebarMenuItem key={s.id}>
          <SidebarMenuButton
            isActive={isActive}
            className="h-auto py-2.5"
            onClick={() => onSelectSession(s.id)}
          >
            <span className="flex w-full items-start gap-2 pr-12">
              {s.repoFullName ? (
                s.status === 'RUNNING' ? (
                  <RunningRepoAvatar fullName={s.repoFullName} size={18} />
                ) : (
                  <RepoAvatar fullName={s.repoFullName} size={18} />
                )
              ) : null}
              <span className="min-w-0 flex-1">
                <span className="flex w-full items-center gap-1.5 text-sm leading-snug">
                  <span className="min-w-0 flex-1 truncate">{s.prompt}</span>
                </span>
                <span className="flex w-full items-center gap-1.5 text-xs text-muted-foreground">
                  {s.repoFullName ? (
                    <span className="min-w-0 flex-1 truncate">{s.repoFullName}</span>
                  ) : null}
                  <span suppressHydrationWarning className="shrink-0">
                    {timeAgo(s.createdAt)}
                  </span>
                </span>
              </span>
            </span>
          </SidebarMenuButton>
          <SessionActions
            pinned={s.pinned}
            onTogglePin={() => onTogglePin(s.id, !s.pinned)}
            onDelete={() => onDeleteSession(s.id)}
            canDelete={s.status !== 'RUNNING'}
          />
        </SidebarMenuItem>
      )
    })
  }

  return (
    <>
      <SidebarHeader>
        <div className="flex items-center justify-between px-2 py-1">
          <ForgeMark />
          <div className="flex items-center gap-1 text-muted-foreground">
            <button
              onClick={onOpenSearch}
              className="rounded p-1.5 hover:bg-sidebar-accent hover:text-sidebar-foreground"
              aria-label="Search sessions"
              title="Search sessions (Ctrl+K)"
            >
              <HugeiconsIcon icon={Search01Icon} size={15} />
            </button>
            <button
              onClick={onClose}
              className="rounded p-1.5 hover:bg-sidebar-accent hover:text-sidebar-foreground"
              aria-label={closeTitle}
              title={closeTitle}
            >
              <HugeiconsIcon icon={PanelLeftIcon} size={14} />
            </button>
          </div>
        </div>
        <Link
          href="/"
          title="New session (Ctrl+Shift+O)"
          onClick={onLinkNavigate}
          className={`flex items-center gap-2 rounded-md px-2 py-2 text-sm font-medium hover:bg-sidebar-accent ${pathname === '/' ? 'bg-sidebar-accent text-sidebar-accent-foreground' : ''}`}
        >
          <HugeiconsIcon icon={Add01Icon} size={14} /> New session
        </Link>
      </SidebarHeader>
      <SidebarContent>
        {pinnedSessions.length > 0 ? (
          <SidebarGroup>
            <SidebarGroupContent>
              <button
                type="button"
                onClick={() => setPinnedOpen((open) => !open)}
                aria-expanded={pinnedOpen}
                aria-controls="pinned-sessions"
                className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-sm text-foreground hover:bg-sidebar-accent"
              >
                <HugeiconsIcon
                  icon={pinnedOpen ? ArrowDown01Icon : ArrowRight01Icon}
                  size={12}
                  className="text-muted-foreground"
                  aria-hidden="true"
                />
                <span>Pinned Sessions</span>
              </button>
              {pinnedOpen ? (
                <SidebarMenu id="pinned-sessions" className="gap-2">
                  {renderSessions(pinnedSessions)}
                </SidebarMenu>
              ) : null}
            </SidebarGroupContent>
          </SidebarGroup>
        ) : null}
        <SidebarGroup>
          <SidebarGroupContent>
            <button
              type="button"
              onClick={() => setRecentOpen((open) => !open)}
              aria-expanded={recentOpen}
              aria-controls="recent-sessions"
              className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-sm text-foreground hover:bg-sidebar-accent"
            >
              <HugeiconsIcon
                icon={recentOpen ? ArrowDown01Icon : ArrowRight01Icon}
                size={12}
                className="text-muted-foreground"
                aria-hidden="true"
              />
              <span>Recent Sessions</span>
            </button>
            {recentOpen ? (
              <SidebarMenu id="recent-sessions" className="gap-2">
                {recentSessions.length === 0 ? (
                  <div className="px-2 py-2 text-sm text-muted-foreground text-center mt-2">
                    {sessions.length === 0 ? 'No sessions yet' : 'No recent sessions'}
                  </div>
                ) : (
                  renderSessions(recentSessions)
                )}
              </SidebarMenu>
            ) : null}
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <div className="flex items-center gap-2 px-2 py-2">
          <UserAvatar user={user} />
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium">{user?.name ?? 'User'}</div>
            <div className="truncate text-xs text-muted-foreground">{user?.email ?? ''}</div>
          </div>
          <ThemeToggle />
          <LogoutButton />
        </div>
      </SidebarFooter>
      <SearchDialog open={searchOpen} onOpenChange={onSearchOpenChange} />
    </>
  )
}

export function AppSidebar({
  user,
  recentSessions,
}: {
  user?: SidebarUser
  recentSessions: SessionSummary[]
}) {
  const pathname = usePathname()
  const router = useRouter()
  const { open, setOpen, toggleSidebar } = useSidebar()
  const [peek, setPeek] = useState(false)
  const [peekShown, setPeekShown] = useState(false)
  const closeTimer = useRef<number | null>(null)
  const [sessions, setSessions] = useState(recentSessions)
  const [searchOpen, setSearchOpen] = useState(false)

  useHotkeys('ctrl+k', (event) => {
    event.preventDefault()
    setSearchOpen((open) => !open)
  })
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.shiftKey && event.code === 'KeyO') {
        event.preventDefault()
        router.push('/')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [router])

  useEffect(() => {
    setSessions(recentSessions)
  }, [recentSessions])

  useEffect(() => {
    if (pathname === '/connect-github') return
    const refresh = async () => {
      try {
        const data = await listSessions()
        setSessions(data.sessions)
      } catch {}
    }
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [pathname])

  useEffect(() => {
    const onStatus = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId: string; status: string }>).detail
      if (!detail) return
      setSessions((previous) =>
        previous.map((s) => (s.id === detail.sessionId ? { ...s, status: detail.status } : s)),
      )
    }
    window.addEventListener('forge:session-status', onStatus)
    return () => window.removeEventListener('forge:session-status', onStatus)
  }, [])

  function openPeek() {
    if (closeTimer.current) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
    setPeek(true)
    requestAnimationFrame(() => requestAnimationFrame(() => setPeekShown(true)))
  }

  function closePeek() {
    setPeekShown(false)
    if (closeTimer.current) window.clearTimeout(closeTimer.current)
    closeTimer.current = window.setTimeout(() => {
      setPeek(false)
      closeTimer.current = null
    }, 200)
  }

  // Clicking the panel icon while peeking pins the real sidebar open.
  function pinPeek() {
    if (closeTimer.current) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
    setPeek(false)
    setPeekShown(false)
    setOpen(true)
  }

  async function handleDelete(id: string) {
    setSessions((previous) => previous.filter((s) => s.id !== id))
    if (pathname === `/sessions/${id}`) router.push('/')
    try {
      await deleteSession(id)
    } catch {
      // put the row back if the delete failed
      try {
        const data = await listSessions()
        setSessions(data.sessions)
      } catch {}
    }
  }

  async function handleTogglePin(id: string, pinned: boolean) {
    const previous = sessions.find((s) => s.id === id)
    setSessions((current) =>
      current.map((s) =>
        s.id === id ? { ...s, pinned, pinnedAt: pinned ? new Date().toISOString() : null } : s,
      ),
    )
    try {
      const result = await pinSession(id, pinned)
      setSessions((current) =>
        current.map((s) =>
          s.id === id ? { ...s, pinned: result.pinned, pinnedAt: result.pinnedAt } : s,
        ),
      )
    } catch {
      if (previous) {
        setSessions((current) => current.map((s) => (s.id === id ? previous : s)))
      }
    }
  }

  useEffect(
    () => () => {
      if (closeTimer.current) window.clearTimeout(closeTimer.current)
    },
    [],
  )

  if (pathname === '/connect-github') return null

  const sidebarBody = (
    <SidebarBody
      user={user ?? null}
      sessions={sessions}
      pathname={pathname}
      onSelectSession={(id) => {
        closePeek()
        router.push(`/sessions/${id}`)
      }}
      onDeleteSession={handleDelete}
      onTogglePin={handleTogglePin}
      onLinkNavigate={closePeek}
      onOpenSearch={() => setSearchOpen(true)}
      searchOpen={searchOpen}
      onSearchOpenChange={setSearchOpen}
      onClose={peek && !open ? pinPeek : toggleSidebar}
      closeTitle={peek && !open ? 'Keep sidebar open' : 'Close sidebar'}
    />
  )

  return (
    <>
      {!open && !peek ? (
        <div
          aria-hidden="true"
          className="fixed inset-y-0 left-0 z-30 hidden w-3 md:block"
          onMouseEnter={openPeek}
        />
      ) : null}
      {peek && !open ? (
        <div
          onMouseEnter={openPeek}
          onMouseLeave={closePeek}
          className={`fixed inset-y-0 left-0 z-40 hidden w-80 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground transition-[transform,opacity] duration-200 ease-out md:flex ${peekShown ? 'translate-x-0 opacity-100' : '-translate-x-8 opacity-0'}`}
        >
          {sidebarBody}
        </div>
      ) : null}
      <Sidebar className="bg-sidebar text-sidebar-foreground">{sidebarBody}</Sidebar>
    </>
  )
}
