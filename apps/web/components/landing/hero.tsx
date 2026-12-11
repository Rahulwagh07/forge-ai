import { StartBuildingButton } from './google-cta'
import { Branches } from './branches'

export function Hero() {
  return (
    <section id="demo" aria-labelledby="hero-h" className="overflow-hidden text-center">
      <div className="mx-auto max-w-5xl px-6 pt-[clamp(3rem,9vh,7rem)]">
        <h1
          id="hero-h"
          className="text-[clamp(2.65rem,6.4vw,6rem)] font-[420] leading-[1.02] tracking-[-0.055em]"
        >
          Hand off a task.
          <br />
          Review the{' '}
          <em className="inline-block font-[Georgia,serif] font-normal text-[#ad421e]">pull request.</em>
        </h1>
        <p className="mx-auto mt-7 max-w-[32rem] text-pretty text-lg leading-7 text-brand-text-muted max-sm:text-base">
          Forge reads your repository, proposes a plan, then writes and tests the code in an isolated workspace.
        </p>
        <div className="mt-8 flex flex-wrap items-center justify-center gap-6">
          <StartBuildingButton />
          <a href="#workflow" className="group inline-flex items-center gap-2 text-sm">
            How it works
            <span aria-hidden="true" className="motion-safe:transition-transform group-hover:translate-y-1">↓</span>
          </a>
        </div>
      </div>
      <Branches />
      <div className="mx-auto max-w-7xl px-5 md:px-10">
        <img className="block w-full rounded-xl border border-brand-border shadow-xl shadow-orange-950/5"
          src="/landing/media/dashboard.png" alt="Forge dashboard with a task composer and recent sessions" />
      </div>
    </section>
  )
}
