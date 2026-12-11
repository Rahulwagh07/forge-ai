'use client'

import { useEffect, useRef } from 'react'
import styles from './repository-layers.module.css'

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
    <div ref={scene} className={styles.scene} aria-hidden="true">
      {[source, checks].map((stack, index) => (
        <div key={index} className={styles.stack}>
          {stack.map(([title, code]) => (
            <div key={title} className={styles.sheet}>
              <div className={styles.title}>{title}</div>
              <pre>{code}</pre>
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}
