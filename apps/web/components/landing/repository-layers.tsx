'use client'

import { useEffect, useRef } from 'react'
import { cn } from '@/lib/utils'

const codeStyle =
  'px-[5cqw] py-[3cqw] [font-family:ui-monospace,Consolas,monospace] text-[length:4cqw] leading-[1.5]'

const source = [
  ['perps', '  ├─ src\n  │  └─ orders.ts\n  └─ tests\n     └─ orders.test.ts'],
  [
    'orders.ts',
    'export function resolvePrice(order) {\n  const { type, markPrice } = order\n  if (type === "market") {\n    return order.lastPrice ?? markPrice\n  }\n}',
  ],
  [
    'orders.diff',
    '  if (type === "market") {\n−   return order.lastPrice\n+   return order.lastPrice ?? markPrice\n  }',
  ],
]

const checks = [
  [
    'orders.test.ts',
    'test("market order", () => {\n  const order = marketOrder()\n  expect(resolvePrice(order))\n    .toBe(order.markPrice)\n})',
  ],
  ['terminal', '$ bun test\n  ✓ market orders\n  ✓ limit orders\n  ✓ price fallback'],
  ['fix/market-orders', '  ●  Add regression test\n  │\n  ●  Resolve fallback price\n ╱\n●  main'],
]

export function RepositoryLayers() {
  const scene = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const layers = scene.current!
    const hero = layers.parentElement!
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')

    function move(event: PointerEvent) {
      if (event.pointerType !== 'mouse') return
      const bounds = hero.getBoundingClientRect()
      const x = (event.clientX - bounds.left) / bounds.width - 0.5
      const y = (event.clientY - bounds.top) / bounds.height - 0.5
      layers.style.setProperty('--yaw', `${x * 7}deg`)
      layers.style.setProperty('--pitch', `${-y * 5}deg`)
    }

    function reset() {
      layers.style.removeProperty('--yaw')
      layers.style.removeProperty('--pitch')
    }

    function scroll() {
      const distance = Math.min(400, Math.max(0, window.scrollY))
      layers.style.setProperty('--drift', `${distance * 0.045}px`)
    }

    function disconnect() {
      hero.removeEventListener('pointermove', move)
      hero.removeEventListener('pointerleave', reset)
      window.removeEventListener('scroll', scroll)
      reset()
      layers.style.removeProperty('--drift')
    }

    function syncMotion() {
      if (reduced.matches) return disconnect()
      hero.addEventListener('pointermove', move)
      hero.addEventListener('pointerleave', reset)
      window.addEventListener('scroll', scroll, { passive: true })
      scroll()
    }

    syncMotion()
    reduced.addEventListener('change', syncMotion)
    return () => {
      reduced.removeEventListener('change', syncMotion)
      disconnect()
    }
  }, [])

  return (
    <div
      ref={scene}
      className="pointer-events-none absolute inset-0 overflow-hidden select-none opacity-44 [mask-image:linear-gradient(to_right,black_12%,transparent_30%,transparent_70%,black_88%)] [@media(max-width:900px)]:opacity-30 [@media(max-width:900px)]:[mask-image:linear-gradient(to_right,black,transparent_21%,transparent_79%,black)]"
      aria-hidden="true"
    >
      {[source, checks].map((stack, index) => (
        <div
          key={index}
          className={cn(
            'absolute left-[12%] top-[68%] aspect-[1.65] w-[clamp(12rem,18vw,20rem)] [--angle:-32deg] last:left-[88%] last:[--angle:32deg] [container-type:inline-size] transform-3d',
            '[transform:translate(-50%,calc(-50%_+_var(--drift,0px)))_perspective(950px)_rotateY(var(--yaw,0deg))_rotateX(calc(56deg_+_var(--pitch,0deg)))_rotateZ(var(--angle))]',
            'motion-safe:[transition:transform_360ms_cubic-bezier(0.22,1,0.36,1)]',
            '[@media(max-width:900px)]:top-[72%] [@media(max-width:900px)]:left-0 [@media(max-width:900px)]:w-[25vw] [@media(max-width:900px)]:last:left-full',
          )}
        >
          {stack.map(([title, code], layer) => (
            <div
              key={title}
              className={cn(
                'absolute inset-0 overflow-hidden rounded-[4cqw] border border-brand-text-muted bg-brand-background [box-shadow:0_3px_var(--brand-border),0_12px_24px_rgb(0_0_0/9%)] [--height:0px] first:[--height:-25cqw] last:[--height:25cqw] [transform:translateZ(var(--height))]',
                layer !== 1 && 'motion-safe:animate-[assemble_13s_ease-in-out_infinite]',
                index === 1 && 'motion-safe:[animation-delay:-5s]',
              )}
            >
              <div
                className={cn(
                  codeStyle,
                  'border-b border-brand-border bg-brand-surface font-semibold',
                )}
              >
                {title}
              </div>
              <pre className={codeStyle}>{code}</pre>
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}
