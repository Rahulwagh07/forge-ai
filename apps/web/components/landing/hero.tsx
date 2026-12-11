import { Reveal } from './reveal'
import { StartBuildingButton } from './google-cta'
import { RepositoryLayers } from './repository-layers'

export function Hero() {
  return (
    <section
      className="flex flex-col items-center overflow-visible bg-brand-background text-brand-text-primary"
      id="demo"
      aria-labelledby="hero-h"
    >
      <div className="relative flex w-full flex-col items-center pt-16 pb-12 max-md:pt-10 max-md:pb-8">
        <RepositoryLayers />
        <div className="relative flex flex-col items-center px-6 text-center">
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
            <p className="mt-6 max-w-xl text-pretty text-base leading-7 text-brand-text-primary/70">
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
      </div>
      <Reveal
        delay={140}
        className="w-[min(75rem,calc(100%-5rem))] pb-4 max-md:w-[calc(100%-2rem)]"
      >
        <picture>
          <source
            media="(max-width: 639px)"
            srcSet="/landing/media/perps-mobile.png"
            width={970}
            height={1600}
          />
          <img
            src="/landing/media/perps.png"
            width={2780}
            height={1600}
            alt="Example Forge session for perps, showing the market order fix and its regression test."
            className="block w-full rounded-xl border border-brand-border shadow-[0_15px_60px_-22px_rgba(0,0,0,.18)]"
          />
        </picture>
      </Reveal>
    </section>
  )
}
