'use client'

import { useEffect, useRef } from 'react'

export function PixelField() {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current!
    const hero = canvas.parentElement!
    const context = canvas.getContext('2d')
    if (!context) return

    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    const spacing = 24
    let pixels: { x: number; y: number; offset: number; velocity: number; angle: number }[] = []
    let frame = 0
    let lastTime = 0
    let pointerX = Infinity
    let pointerY = Infinity

    const draw = (time: number) => {
      const step = Math.min(1.5, (time - lastTime) / 16.67)
      lastTime = time
      frame = 0
      context.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight)
      let moving = false
      for (const pixel of pixels) {
        const dx = pixel.x - pointerX
        const dy = pixel.y - pointerY
        const distance = Math.hypot(dx, dy)
        const influence = Math.max(0, 1 - distance / 128)
        if (influence) pixel.angle = Math.atan2(dy, dx)
        const target = 38 * influence ** 2
        pixel.velocity += (target - pixel.offset) * 0.14 * step
        pixel.velocity *= 0.76 ** step
        pixel.offset += pixel.velocity * step
        if (Math.abs(target - pixel.offset) + Math.abs(pixel.velocity) > 0.05) moving = true

        const size = 1.5 + Math.min(3, Math.abs(pixel.offset) / 7)
        context.globalAlpha = 0.1 + Math.min(0.38, Math.abs(pixel.offset) / 60)
        context.fillRect(
          pixel.x + Math.cos(pixel.angle) * pixel.offset - size / 2,
          pixel.y + Math.sin(pixel.angle) * pixel.offset - size / 2,
          size,
          size,
        )
      }
      if (moving) frame = requestAnimationFrame(draw)
    }

    const schedule = () => {
      if (!frame && !reduced.matches) frame = requestAnimationFrame(draw)
    }
    const reset = () => {
      cancelAnimationFrame(frame)
      frame = 0
      pointerX = pointerY = Infinity
      const { clientWidth: width, clientHeight: height } = canvas
      const scale = Math.min(devicePixelRatio, 2)
      canvas.width = width * scale
      canvas.height = height * scale
      if (reduced.matches) return
      context.scale(scale, scale)
      context.fillStyle = getComputedStyle(hero).color
      pixels = []
      for (let x = (width % spacing) / 2; x < width; x += spacing) {
        for (let y = spacing / 2; y < height; y += spacing) {
          pixels.push({ x, y, offset: 0, velocity: 0, angle: 0 })
        }
      }
      schedule()
    }
    const point = (event: PointerEvent) => {
      if (reduced.matches) return
      const bounds = canvas.getBoundingClientRect()
      pointerX = event.clientX - bounds.left
      pointerY = event.clientY - bounds.top
      if (event.type === 'pointerdown') {
        for (const pixel of pixels) {
          const distance = Math.hypot(pixel.x - pointerX, pixel.y - pointerY)
          pixel.velocity += 12 * Math.max(0, 1 - distance / 128)
        }
      }
      schedule()
    }
    const leave = () => {
      pointerX = pointerY = Infinity
      schedule()
    }
    const resize = new ResizeObserver(reset)
    resize.observe(hero)
    reduced.addEventListener('change', reset)
    hero.addEventListener('pointermove', point)
    hero.addEventListener('pointerdown', point)
    hero.addEventListener('pointerleave', leave)
    hero.addEventListener('pointercancel', leave)
    return () => {
      cancelAnimationFrame(frame)
      resize.disconnect()
      reduced.removeEventListener('change', reset)
      hero.removeEventListener('pointermove', point)
      hero.removeEventListener('pointerdown', point)
      hero.removeEventListener('pointerleave', leave)
      hero.removeEventListener('pointercancel', leave)
    }
  }, [])

  return (
    <canvas
      ref={ref}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 size-full [mask-image:linear-gradient(transparent,black_16%,black_82%,transparent)]"
    />
  )
}
