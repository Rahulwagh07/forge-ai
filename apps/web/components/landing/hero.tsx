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
              Give Forge a bug to fix or a feature to build. It reads your code, shares a plan, and
              opens a pull request with the changes and test results.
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
        <div id="session-preview" className="relative isolate mb-8">
          <div className="overflow-hidden rounded-[15px] bg-white [box-shadow:0_3px_8px_rgb(0_0_0/4%),0_24px_60px_-16px_rgb(0_0_0/16%)] min-[900px]:w-[65%]">
            <div
              className="relative grid h-[38px] place-items-center bg-[linear-gradient(#fafafa,#f3f3f3)] text-black/62 [font:500_13px_system-ui,sans-serif] [@media(max-width:899px)]:text-[11px] [@media(max-width:899px)]:h-8"
              aria-hidden="true"
            >
              <span className="absolute left-[15px] flex gap-[7px] [&>i]:size-[11px] [&>i]:rounded-[50%] [@media(max-width:899px)]:[&>i]:size-[9px]">
                <i className="bg-[#ff5f57]" />
                <i className="bg-[#febc2e]" />
                <i className="bg-[#28c840]" />
              </span>
              Forge — perps
            </div>
            {/* Split the capture at the 805px workspace divider (1390px total). */}
            <picture className="block min-[900px]:w-[95%] min-[900px]:overflow-hidden">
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
                className="block w-full min-[900px]:w-[172.67%] min-[900px]:max-w-none"
              />
            </picture>
          </div>
          <div
            className="hidden min-[900px]:block absolute top-[12%] right-0 aspect-[585/800] w-[38%] overflow-hidden rounded-[15px] bg-white bg-[url('/landing/media/perps.png')] bg-size-[auto_100%] bg-top-right bg-no-repeat [box-shadow:0_5px_16px_rgb(0_0_0/6%),0_28px_65px_-15px_rgb(0_0_0/20%)]"
            aria-hidden="true"
          />
        </div>
      </Reveal>
    </section>
  )
}
