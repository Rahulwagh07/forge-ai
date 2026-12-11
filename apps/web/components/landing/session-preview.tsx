'use client'

import { useState } from 'react'
import { ForgeMark } from './landing-nav'

const diff = [
  'export function search(items, query) {',
  '-  const term = query.toLowerCase()',
  '+  const term = query.trim().toLowerCase()',
  '  return items.filter(item =>',
  '    item.name.toLowerCase().includes(term)',
  '  )',
  '}',
]
const output = [
  '$ bun test search.test.ts',
  '',
  '✓ matches a product by name',
  '✓ ignores capitalization',
  '✓ ignores surrounding spaces',
  '',
  '3 passed · 0 failed',
]

export function SessionPreview() {
  const [tests, setTests] = useState(false)
  return (
    <section
      aria-label="Example Forge session"
      className="overflow-hidden rounded-2xl border border-brand-border bg-white text-sm shadow-[0_20px_60px_-30px_rgb(0_0_0/0.15)]"
    >
      <header className="flex items-center gap-3 border-b border-brand-border px-6 py-4">
        <ForgeMark />
        <span>storefront</span>
        <span className="text-brand-text-muted">/</span>
        <span className="truncate">Fix product search</span>
        <span className="ml-auto font-mono text-xs text-brand-text-primary/60 max-sm:hidden">
          fix/search-whitespace
        </span>
      </header>
      <div className="grid lg:grid-cols-[.85fr_1.15fr]">
        <div className="flex flex-col gap-7 border-brand-border p-6 sm:p-9 max-lg:border-b lg:border-r">
          <p className="ml-auto max-w-sm rounded-2xl rounded-br-sm bg-brand-surface px-5 py-4 leading-6">
            Searching for “ boots ” returns nothing. Ignore extra spaces and add a regression test.
          </p>
          <div className="flex items-center gap-2 font-medium">
            <ForgeMark /> Forge
          </div>
          <p className="-mt-4 max-w-sm leading-6 text-brand-text-primary/75">
            I trimmed the search term before matching it against product names. All three search
            tests pass.
          </p>
          <div className="mt-auto flex items-center gap-2 text-xs">
            <span aria-hidden="true">✓</span> Ready for review
          </div>
        </div>
        <div className="min-w-0">
          <div className="flex gap-6 border-b border-brand-border px-6">
            {['Changes', 'Test output'].map((label, index) => (
              <button
                key={label}
                type="button"
                aria-pressed={tests === Boolean(index)}
                onClick={() => setTests(Boolean(index))}
                className="cursor-pointer border-b-2 border-transparent py-4 text-brand-text-primary/60 transition-colors hover:text-brand-text-primary aria-pressed:border-current aria-pressed:text-brand-text-primary"
              >
                {label}
              </button>
            ))}
          </div>
          <div key={String(tests)} className="session-content pb-7">
            <div className="px-6 py-5 font-mono text-xs text-brand-text-primary/65">
              {tests ? 'search.test.ts' : 'src/catalog/search.ts'}
            </div>
            <pre className="overflow-x-auto text-[clamp(11px,1vw,13px)] leading-8">
              {(tests ? output : diff).map((line, index) => (
                <code
                  key={index}
                  className={`block w-max min-w-full whitespace-pre pr-4 [font-family:ui-monospace,Consolas,monospace] ${line.startsWith('+') ? 'bg-black/[.065] font-semibold' : line.startsWith('-') ? 'bg-black/[.025] text-brand-text-primary/50 line-through' : ''}`}
                >
                  <span
                    aria-hidden="true"
                    className="inline-block w-10 text-center text-brand-text-muted sm:w-14"
                  >
                    {tests ? '' : index + 1 - Number(index >= 2)}
                  </span>
                  {line}
                </code>
              ))}
            </pre>
          </div>
        </div>
      </div>
    </section>
  )
}
