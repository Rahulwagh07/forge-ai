'use client'

import { useEffect, useRef } from 'react'

const sites = [210, 600, 990]
const names = ['repository', 'sandbox', 'test server']
const clamp = (n: number) => Math.max(0, Math.min(1, n))
function ease(n: number) {
  const t = clamp(n)
  return t * t * (3 - 2 * t)
}

function renderer(ctx: CanvasRenderingContext2D) {
  function face(fill: string, ...points: number[]) {
    ctx.beginPath()
    ctx.moveTo(points[0]!, points[1]!)
    for (let i = 2; i < points.length; i += 2) ctx.lineTo(points[i]!, points[i + 1]!)
    ctx.closePath()
    ctx.fillStyle = fill
    ctx.fill()
    ctx.strokeStyle = 'rgba(0,0,0,.13)'
    ctx.lineWidth = 0.8
    ctx.stroke()
  }

  // Project the two horizontal axes onto slopes of +/- 1:2.
  function box(x: number, y: number, width: number, depth: number, height: number, dark = false) {
    const left = x - (width + depth) / 2
    const back = y - (width + depth) / 4 - height
    const front = back + (width + depth) / 2
    const right = left + width + depth
    face(
      dark ? '#414141' : '#e7e7e7',
      left,
      back + depth / 2,
      left + width,
      front,
      left + width,
      front + height,
      left,
      back + depth / 2 + height,
    )
    face(
      dark ? '#191919' : '#bdbdbd',
      left + width,
      front,
      right,
      back + width / 2,
      right,
      back + width / 2 + height,
      left + width,
      front + height,
    )
    face(
      dark ? '#626262' : '#fcfcfc',
      left,
      back + depth / 2,
      left + depth,
      back,
      right,
      back + width / 2,
      left + width,
      front,
    )
  }

  function shadow(x: number, y: number, radius: number) {
    ctx.save()
    ctx.translate(x, y)
    ctx.scale(1, 0.43)
    const shade = ctx.createRadialGradient(0, 0, 0, 0, 0, radius)
    shade.addColorStop(0, 'rgba(0,0,0,.24)')
    shade.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = shade
    ctx.fillRect(-radius, -radius, radius * 2, radius * 2)
    ctx.restore()
  }

  function tree(x: number, y: number, size: number) {
    shadow(x, y, size)
    box(x, y, 3, 3, 16, true)
    box(x, y - 12, size, size, size * 1.5)
    box(x, y - 12 - size * 1.5, size * 0.62, size * 0.62, size * 0.6)
  }

  function station(x: number, index: number, progress: number, spread: number) {
    box(x + 65, 248, 13, 13, 12)
    box(x + 65, 236, 10, 10, 3, true)
    shadow(x, 221, 94)
    box(x, 222, 68, 68, 8)
    for (let layer = 0; layer < 4; layer++) {
      const built = ease((progress * 4 - layer - 0.35) / 0.65)
      if (!built) break
      const y = 214 - layer * (23 + spread) - 32 * (1 - built)
      ctx.save()
      ctx.globalAlpha = built
      if (index === 0) {
        // Stacked source files with a raised tab.
        box(x, y, 53, 63, 15)
        box(x - 14, y - 15, 20, 12, 5)
        box(x + 12, y - 15, 14, 3, 1, true)
      } else if (index === 1) {
        box(x, y, 64, 64, 5)
        for (const side of [-1, 1]) box(x + side * 47, y - 5, 6, 6, 18)
        box(x, y - 5, 25, 25, 16, true)
      } else {
        box(x, y, 58, 51, 20)
        for (let i = 0; i < 5; i++) {
          const sx = x + 10 + i * 7
          const sy = y + 12 - i * 3.5
          face('#444', sx, sy, sx + 3, sy - 1.5, sx + 3, sy + 6, sx, sy + 7.5)
        }
      }
      ctx.restore()
    }
    if (progress > 0.9 && index === 1) {
      ctx.save()
      ctx.globalAlpha = ease((progress - 0.9) * 10)
      const roof = 214 - 4 * (23 + spread)
      box(x, roof, 66, 66, 6)
      box(x, roof - 6, 23, 23, 8)
      box(x, roof - 14, 2, 2, 24, true)
      box(x, roof - 38, 4, 4, 4, true)
      ctx.restore()
    }
  }

  function pathY(x: number) {
    return 277 - 21 * Math.sin(((x - sites[0]!) * Math.PI) / 390) ** 2
  }

  function landscape() {
    ctx.save()
    ctx.shadowColor = 'rgba(0,0,0,.13)'
    ctx.shadowBlur = 24
    ctx.shadowOffsetY = 14
    face('#ddd', 24, 222, 196, 136, 1004, 136, 1176, 222, 1176, 240, 1004, 326, 196, 326, 24, 240)
    ctx.restore()
    face('#bbb', 1004, 308, 1176, 222, 1176, 240, 1004, 326)
    face('#fafafa', 24, 222, 196, 136, 1004, 136, 1176, 222, 1004, 308, 196, 308)
    for (let i = 0; i < 3; i++) {
      ctx.beginPath()
      ctx.lineCap = 'round'
      for (let x = 171; x <= 1029; x += 3) ctx.lineTo(x, pathY(x))
      ctx.strokeStyle = ['#ddd', '#fff', '#d5d5d5'][i]!
      ctx.lineWidth = [29, 26, 1.5][i]!
      if (i === 2) ctx.setLineDash([6, 9])
      ctx.stroke()
      ctx.setLineDash([])
    }
    for (const x of [307, 697]) {
      for (const y of [171, 178]) {
        ctx.fillStyle = '#ddd'
        ctx.fillRect(x - 52, y, 285, 2)
      }
      for (const offset of [18, 88, 158]) {
        box(x + offset, 180, 8, 8, 6)
        box(x + offset, 174, 4, 4, 3, true)
      }
      for (let i = 0; i < 3; i++) {
        box(x + 67 + i * 24, 215, 14, 14, 9)
        box(x + 67 + i * 24, 206, 12, 12, 3, true)
      }
      for (const offset of [0, 187]) {
        const post = x + offset
        shadow(post, 237, 15)
        box(post, 237, 5, 5, 6)
        box(post, 231, 2, 2, 33, true)
        box(post, 198, 9, 9, 10)
        box(post, 188, 10, 10, 2, true)
      }
    }
    for (const [x, y, size] of [
      [105, 227, 17],
      [129, 207, 12],
      [145, 234, 9],
      [302, 194, 10],
      [341, 159, 12],
      [422, 163, 17],
      [446, 170, 10],
      [503, 215, 18],
      [530, 224, 9],
      [679, 192, 12],
      [720, 165, 18],
      [744, 174, 11],
      [836, 160, 10],
      [892, 212, 14],
      [915, 200, 10],
      [1073, 201, 16],
      [1094, 225, 11],
      [1061, 234, 10],
    ] as const)
      tree(x, y, size)
    for (const x of [357, 777]) {
      for (let i = 0; i < 3; i++) tree(x + i * 21, 294 - (i % 2) * 6, 8 + i * 2)
      box(x + 90, 295, 30, 9, 6)
      box(x + 90, 289, 31, 10, 2, true)
    }
  }

  // Cache the terrain so only Forge and the construction sites need repainting.
  landscape()
  const ground = document.createElement('canvas')
  ground.width = ctx.canvas.width
  ground.height = ctx.canvas.height
  ground.getContext('2d')!.drawImage(ctx.canvas, 0, 0)

  return (time: number, active: number, from: number, hover: number[], still: boolean) => {
    ctx.clearRect(0, 0, 1200, 380)
    ctx.drawImage(ground, 0, 0, 1200, 380)
    const distance = sites[active]! - from
    const duration = walkDuration(distance)
    const travel = still ? 1 : ease(time / duration)
    const x = from + distance * travel
    const work = time - duration
    const progress = still ? 1 : work < 0 ? 1 - ease(time / duration) : clamp(work / 5200)
    sites.forEach((site, i) => station(site, i, i === active ? progress : 1, hover[i]! * 7))
    const stride =
      still || travel === 1
        ? 0
        : Math.sin(((x - from) * Math.PI) / 19) * Math.sin(travel * Math.PI) ** 0.35
    const y = pathY(x)
    const body = y - 3 * Math.abs(stride)
    const direction = distance < 0 && work < 0 ? -1 : 1
    const phase = (progress * 4) % 1
    const building = !still && work >= 0 && progress < 1
    const reach = building ? Math.sin(phase * Math.PI) : 0
    shadow(x, y + 2, 33)
    for (const side of [-1, 1]) {
      box(x + side * (8 + stride * 4), y - Math.max(0, side * stride) * 6, 8, 9, 8, true)
    }
    box(x, body - 7, 15, 15, 17, true)
    box(x, body - 24, 22, 22, 22, true)
    ctx.fillStyle = 'white'
    for (const offset of [6, 15])
      ctx.fillRect(x + direction * offset - 1.5, body - 26 - offset / 2, 3, 5)
    box(x - 18, body - 12 - stride * 4, 7, 7, 11, true)
    const hand = body - 14 + stride * 4 - reach * 17
    box(x + 19, hand, 7, 7, 12, true)
    if (building && phase < 0.72) {
      const lift = ease(phase / 0.72)
      const target = 214 - Math.floor(progress * 4) * (23 + hover[active]! * 7) - 10
      const partX = x + 23 + lift * 12
      const partY = hand - 12 + (target - hand + 12) * lift - 35 * Math.sin(lift * Math.PI)
      ctx.save()
      ctx.globalAlpha = ease(phase * 9) * (1 - ease((phase - 0.55) / 0.17))
      box(partX, partY, 10 + lift * 15, 10 + lift * 15, 7)
      ctx.restore()
    }
  }
}

function walkDuration(distance: number) {
  return Math.max(1200, Math.abs(distance) * 8)
}
export function ForgeWorld() {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current!
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const scale = Math.min(2, devicePixelRatio)
    canvas.width = 1200 * scale
    canvas.height = 380 * scale
    ctx.scale(scale, scale)
    const draw = renderer(ctx)
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    let frame = 0
    let visible = false
    let active = 1
    let from = sites[active]!
    let elapsed = 1900
    let last = 0
    let hovered = -1
    const spread = [0, 0, 0]
    function select(index: number) {
      from += (sites[active]! - from) * ease(elapsed / walkDuration(sites[active]! - from))
      active = index
      elapsed = 0
    }
    function tick(now: number) {
      frame = 0
      if (!visible) return
      const delta = Math.min(64, now - last)
      last = now
      elapsed += delta
      if (elapsed > walkDuration(sites[active]! - from) + 6800) select((active + 1) % sites.length)
      spread.forEach((value, i) => {
        spread[i] = value + ((hovered === i ? 1 : 0) - value) * (1 - Math.exp(-delta / 130))
      })
      draw(elapsed, active, from, spread, reduced.matches)
      if (!reduced.matches) frame = requestAnimationFrame(tick)
    }
    function refresh() {
      if (!frame && visible) frame = requestAnimationFrame(tick)
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = !!entry?.isIntersecting
      refresh()
    })
    observer.observe(canvas)
    reduced.addEventListener('change', refresh)
    const buttons = canvas.parentElement!.querySelectorAll('button')
    const enter = (event: Event) => {
      hovered = Array.from(buttons).indexOf(event.currentTarget as HTMLButtonElement)
    }
    const leave = () => {
      hovered = -1
    }
    const build = (event: Event) => {
      enter(event)
      select(hovered)
      if (reduced.matches) {
        from = sites[active]!
        elapsed = 5800
      }
      refresh()
    }
    buttons.forEach((button) => {
      button.addEventListener('pointerenter', enter)
      button.addEventListener('pointerleave', leave)
      button.addEventListener('click', build)
    })
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      reduced.removeEventListener('change', refresh)
      buttons.forEach((button) => {
        button.removeEventListener('pointerenter', enter)
        button.removeEventListener('pointerleave', leave)
        button.removeEventListener('click', build)
      })
    }
  }, [])
  return (
    <div className="relative mx-auto w-full max-w-[1200px]">
      <canvas ref={ref} width={1200} height={380} className="block w-full" aria-hidden="true" />
      {names.map((name, index) => (
        <button
          key={name}
          type="button"
          aria-label={`Have Forge rebuild the ${name}`}
          style={{ left: `${sites[index]! / 12 - 12}%` }}
          className="absolute top-[17%] h-[66%] w-[24%] cursor-pointer rounded-xl focus-visible:outline-2"
        />
      ))}
    </div>
  )
}
