import { Reveal } from './reveal'
import { StartBuildingButton } from './google-cta'
import { BlockGarden } from './block-garden'

export function Hero() {
  return (
    <section
      className="flex flex-col items-center overflow-visible bg-brand-background text-brand-text-primary"
      id="demo"
      aria-labelledby="hero-h"
    >
      <div className="grid w-full max-w-7xl items-center gap-4 px-10 py-16 max-lg:px-6 max-lg:pt-12 max-lg:pb-6 lg:grid-cols-[1.05fr_1fr]">
        <div className="flex flex-col items-center text-center lg:items-start lg:text-left">
          <Reveal>
            <h1
              className="w-full text-balance text-[clamp(2.2rem,4.6vw,4.25rem)] font-[380] leading-[1.04] tracking-[-0.045em] text-brand-text-primary"
              id="hero-h"
            >
              Your autonomous software engineer
              <br />
              that never stops building
            </h1>
          </Reveal>
          <Reveal delay={80}>
            <p className="mt-6 max-w-lg text-pretty text-base leading-7 text-brand-text-primary/70">
              Describe a task. Forge reads your repo, shows its plan before writing a line, edits
              inside an isolated sandbox, runs the tests, and opens a PR for your review.
            </p>
          </Reveal>
          <Reveal delay={160}>
            <div className="mt-8 flex flex-wrap items-center justify-center gap-2">
              <StartBuildingButton />
              <a
                href="/#workflow"
                className="inline-flex min-h-10 items-center justify-center rounded-full px-4 py-2 text-sm text-brand-text-primary transition-colors hover:bg-brand-surface"
              >
                See how it works
              </a>
            </div>
          </Reveal>
        </div>
        <BlockGarden />
      </div>
      <Reveal
        delay={220}
        className="w-[min(75rem,calc(100%-5rem))] pb-4 max-md:w-[calc(100%-4rem)]"
      >
        <img
          className="block w-full rounded-xl border border-brand-border"
          src="/landing/media/dashboard.png"
          alt=""
        />
      </Reveal>
    </section>
  )
}
