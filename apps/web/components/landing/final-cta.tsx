import { Reveal } from './reveal'
import { StartBuildingButton } from './google-cta'

export function FinalCta() {
  return (
    <section
      className="flex w-full flex-col items-center bg-linear-to-b from-brand-background to-brand-surface text-brand-text-primary"
      aria-labelledby="cta-h"
    >
      <div className="flex w-full max-w-7xl flex-col items-center gap-7 px-6 py-[var(--brand-section-space)] text-center max-md:py-16">
        <Reveal>
          <h2
            className="text-balance text-5xl font-normal leading-[1.1] tracking-tight max-md:text-4xl"
            id="cta-h"
          >
            What’s next in your backlog?
          </h2>
          <p className="mx-auto mt-4 max-w-md text-pretty leading-7 text-brand-text-primary/70">
            Start with one issue. Forge handles the code and tests. You review the pull request and
            decide when to merge.
          </p>
        </Reveal>
        <Reveal delay={90}>
          <StartBuildingButton label="Start building" />
        </Reveal>
      </div>
    </section>
  )
}
