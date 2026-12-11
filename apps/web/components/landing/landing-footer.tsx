'use client'

import { LoginButton } from './login-modal'
import { ForgeMark } from './landing-nav'

export function LandingFooter() {
  const link = 'text-sm text-brand-text-primary/70 transition-colors hover:text-brand-text-primary'
  return (
    <footer className="bg-brand-surface text-brand-text-primary">
      <div className="mx-auto max-w-7xl px-10 max-md:px-6">
        <div className="flex flex-wrap items-center justify-between gap-6 border-t border-brand-border py-9">
          <a href="#top" className="flex items-center gap-2 text-lg">
            <ForgeMark /> Forge
          </a>
          <nav
            aria-label="Footer"
            className="flex gap-7 max-sm:order-last max-sm:w-full max-sm:justify-between max-sm:gap-2"
          >
            <a className={link} href="#workflow">
              How it works
            </a>
            <a className={link} href="#control">
              Control
            </a>
            <a className={link} href="#examples">
              Examples
            </a>
          </nav>
          <LoginButton label="Sign in" className={link} />
        </div>
      </div>
    </footer>
  )
}
