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
  return (
    <div className={styles.scene} aria-hidden="true">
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
