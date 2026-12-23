'use client'

import { HugeiconsIcon } from '@hugeicons/react'
import { Delete02Icon, PinIcon } from '@hugeicons/core-free-icons'

const actionButtonClass =
  'flex size-5 items-center justify-center rounded-[calc(var(--radius-sm)-2px)] p-0 text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2'

export function SessionActions({
  pinned,
  onTogglePin,
  onDelete,
  canDelete = true,
}: {
  pinned: boolean
  onTogglePin: () => void
  onDelete: () => void
  canDelete?: boolean
}) {
  return (
    <div className="pointer-events-none absolute top-1.5 right-1 z-10 flex items-center gap-0.5 opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:opacity-100 group-hover/menu-item:pointer-events-auto group-hover/menu-item:opacity-100 group-focus-within/menu-item:pointer-events-auto group-focus-within/menu-item:opacity-100">
      <button
        type="button"
        title={pinned ? 'Unpin session' : 'Pin session'}
        aria-label={pinned ? 'Unpin session' : 'Pin session'}
        onClick={onTogglePin}
        className={actionButtonClass}
      >
        <HugeiconsIcon
          icon={PinIcon}
          size={14}
          fill={pinned ? 'currentColor' : 'none'}
          aria-hidden="true"
        />
      </button>
      {canDelete ? (
        <button
          type="button"
          title="Delete session"
          aria-label="Delete session"
          onClick={onDelete}
          className={actionButtonClass}
        >
          <HugeiconsIcon icon={Delete02Icon} size={14} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  )
}
