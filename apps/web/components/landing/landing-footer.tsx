'use client'

import { LoginButton } from './login-modal'
import { ForgeMark } from '@/components/forge-mark'

export function LandingFooter() {
  const link = 'text-sm text-brand-text-primary/70 transition-colors hover:text-brand-text-primary'
  return (
    <footer className="bg-brand-surface text-brand-text-primary">
      <div className="mx-auto grid max-w-7xl grid-cols-2 gap-y-10 px-6 pt-10 pb-12 md:grid-cols-[2.5fr_1fr_1fr] md:px-10 md:pt-16 md:pb-14">
        <div className="col-span-2 md:col-span-1">
          <a href="#top" className="flex w-fit items-center gap-2 text-2xl tracking-tight">
            <ForgeMark decorative /> Forge
          </a>
          <p className="mt-3 text-sm text-brand-text-primary/70">Autonomous software engineer</p>
        </div>
        <nav aria-label="Product" className="flex flex-col items-start gap-3">
          <h3 className="mb-1 text-sm font-medium">Product</h3>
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
        <div className="flex flex-col items-start gap-3">
          <h3 className="mb-1 text-sm font-medium">Workspace</h3>
          <LoginButton label="Sign in" className={link} />
          <a className={link} href="#session-preview">
            Session preview
          </a>
        </div>
      </div>
    </footer>
  )
}
