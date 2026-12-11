'use client'

import { useEffect, useRef } from 'react'

// Orthographic projection. The two ground axes share a 2:1 diamond grid.
const tiles = Array.from({ length: 49 }, (_, index) => {
  const x = index % 7
  const z = Math.floor(index / 7)
  const height = 22 + (12 - x - z) * 8 + 16 * Math.cos((x - z) * 1.4)
  return { x, z, height, left: 300 + (x - z) * 39, top: 186 + (x + z) * 20 - height }
})
const drawOrder = [...tiles].sort((a, b) => a.top + a.height - b.top - b.height)

const hitOrder = [...drawOrder].reverse()

export function BlockGarden() {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current!
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    const scale = Math.min(2, window.devicePixelRatio)
    canvas.width = 600 * scale
    canvas.height = 500 * scale
    ctx.scale(scale, scale)
    ctx.lineJoin = 'round'

    let current = tiles[37]!
    let destination = current
    let next = current
    let goal = tiles[11]!
    let previousGoal = goal
    let entered = 0
    let hover: typeof current | undefined
    let started = 0
    let collected = -Infinity
    let frame = 0
    let visible = false

    function paint(time: number) {
      frame = 0
      if (!visible) return
      if (!entered) entered = time
      const motion = !reduced.matches
      const progress = motion ? Math.min(1, (time - started) / 240) : 1
      if (progress >= 1) {
        current = next
        if (current === goal) {
          collected = time
          previousGoal = goal
          goal = tiles[(tiles.indexOf(goal) + 19) % tiles.length]!
        }
        if (current !== destination) {
          const dx = destination.x - current.x
          const dz = destination.z - current.z
          const stride = Math.abs(dx) > Math.abs(dz) ? Math.sign(dx) : 7 * Math.sign(dz)
          next = tiles[tiles.indexOf(current) + stride]!
          started = time
        }
      }
      const t = next === current || started === time ? 0 : progress
      const jump = 128 * t * (1 - t)
      const wave = motion ? Math.sin(time / 650) : 0
      const x = current.left + (next.left - current.left) * t
      const y = current.top + (next.top - current.top) * t
      const brush = ctx!
      brush.clearRect(0, 0, 600, 500)
      const shadow = brush.createRadialGradient(300, 338, 0, 300, 338, 285)
      shadow.addColorStop(0, 'rgba(0,0,0,.23)')
      shadow.addColorStop(1, 'rgba(0,0,0,0)')
      brush.save()
      brush.translate(0, 169)
      brush.scale(1, 0.5)
      brush.fillStyle = shadow
      brush.fillRect(0, 48, 600, 580)
      brush.restore()

      function face(color: string, ...points: number[]) {
        brush.beginPath()
        brush.moveTo(points[0]!, points[1]!)
        for (let i = 2; i < points.length; i += 2) brush.lineTo(points[i]!, points[i + 1]!)
        brush.closePath()
        brush.fillStyle = color
        brush.fill()
        brush.strokeStyle = 'rgba(0,0,0,.09)'
        brush.stroke()
      }

      function block(left: number, top: number, r: number, depth: number, dark = false) {
        const mid = top + r / 2
        face(
          dark ? '#303030' : '#e4e4e4',
          left - r,
          top,
          left,
          mid,
          left,
          mid + depth,
          left - r,
          top + depth,
        )
        face(
          dark ? '#141414' : '#bcbcbc',
          left,
          mid,
          left + r,
          top,
          left + r,
          top + depth,
          left,
          mid + depth,
        )
        face(
          dark ? '#535353' : '#fafafa',
          left,
          top - r / 2,
          left + r,
          top,
          left,
          mid,
          left - r,
          top,
        )
      }

      for (const tile of drawOrder) {
        const delay = (tile.x + tile.z) * 35
        const remaining = motion ? Math.max(0, 1 - Math.max(0, time - entered - delay) / 650) : 0
        const lift = (tile === hover ? 7 : 0) - tile.height * remaining ** 3
        block(tile.left, tile.top - lift, 37, tile.height + lift + 15)
        if (tile === goal) {
          const gx = goal.left
          const gy = goal.top - 27 - lift + wave * 4
          face('#777', gx - 10, gy, gx, gy - 15, gx, gy + 14)
          face('#222', gx + 10, gy, gx, gy - 15, gx, gy + 14)
          face('#aaa', gx - 10, gy, gx, gy - 15, gx + 10, gy, gx, gy - 4)
        }
      }
      const arrival = motion ? Math.max(0, 1 - (time - entered) / 720) : 0
      const floor = y - arrival ** 2 * 95 - (hover === current && current === next ? 7 : 0)
      brush.fillStyle = 'rgba(0,0,0,.16)'
      brush.beginPath()
      brush.ellipse(x, floor, 23 - jump / 4, 10 - jump / 7, 0, 0, Math.PI * 2)
      brush.fill()
      const head = floor - jump - 32
      block(x, head, 24, 31, true)
      brush.fillStyle = 'white'
      for (const offset of [6, 15]) {
        brush.fillRect(x + offset, head + 18 - offset / 2, 3, 7)
      }
      const age = (time - collected) / 500
      if (motion && age < 1) {
        brush.strokeStyle = `rgba(0,0,0,${1 - age})`
        brush.beginPath()
        brush.ellipse(previousGoal.left, previousGoal.top, age * 65, age * 32, 0, 0, Math.PI * 2)
        brush.stroke()
      }
      if (motion || next !== destination || current !== next) frame = requestAnimationFrame(paint)
    }

    function refresh() {
      if (!frame && visible) frame = requestAnimationFrame(paint)
    }
    function move(event: PointerEvent) {
      const bounds = canvas.getBoundingClientRect()
      const x = ((event.clientX - bounds.left) * 600) / bounds.width
      const y = ((event.clientY - bounds.top) * 500) / bounds.height
      hover = hitOrder.find((tile) => Math.abs(tile.left - x) + 2 * Math.abs(tile.top - y) <= 40)
      if (Math.abs(goal.left - x) < 18 && Math.abs(goal.top - 28 - y) < 22) hover = goal
      canvas.style.cursor = hover ? 'pointer' : 'default'
      if (event.type === 'pointerdown' && hover) destination = hover
      refresh()
    }
    function leave() {
      hover = undefined
      refresh()
    }
    function key(event: KeyboardEvent) {
      const { x, z } = destination
      const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key]
      if (!step) return
      event.preventDefault()
      const tile = tiles[z * 7 + x + step]
      if (tile && Math.abs(tile.x - x) <= 1) destination = tile
      refresh()
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = !!entry?.isIntersecting
      refresh()
    })
    observer.observe(canvas)
    reduced.addEventListener('change', refresh)
    canvas.addEventListener('pointermove', move)
    canvas.addEventListener('pointerdown', move)
    canvas.addEventListener('pointerleave', leave)
    canvas.addEventListener('keydown', key)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      reduced.removeEventListener('change', refresh)
      canvas.removeEventListener('pointermove', move)
      canvas.removeEventListener('pointerdown', move)
      canvas.removeEventListener('pointerleave', leave)
      canvas.removeEventListener('keydown', key)
    }
  }, [])

  return (
    <canvas
      ref={ref}
      width={600}
      height={500}
      tabIndex={0}
      aria-label="Guide the cube to the diamond. Select a tile or use the arrow keys."
      className="mx-auto block w-full max-w-[600px] rounded-xl focus-visible:outline-2"
    />
  )
}
