'use client'

import type { PointerEvent } from 'react'

function followPointer(event: PointerEvent<HTMLDivElement>) {
  if (event.pointerType !== 'mouse') return
  const frame = event.currentTarget
  const bounds = frame.getBoundingClientRect()
  const x = (event.clientX - bounds.left) / bounds.width - 0.5
  const y = (event.clientY - bounds.top) / bounds.height - 0.5
  frame.style.setProperty('--tilt', `rotateX(${-y * 2}deg) rotateY(${x * 2}deg)`)
}

export function DashboardPreview() {
  return (
    <div
      className="perspective-[1600px]"
      onPointerMove={followPointer}
      onPointerLeave={(event) => event.currentTarget.style.removeProperty('--tilt')}
    >
      <img
        className="block w-full rounded-xl border border-brand-border motion-safe:[transform:var(--tilt,none)] motion-safe:transition-transform motion-safe:duration-500 motion-safe:ease-out"
        src="/landing/media/dashboard.png"
        alt=""
      />
    </div>
  )
}
