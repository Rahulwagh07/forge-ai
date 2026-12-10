import { randomUUID } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'
import { claimSessionAttempt, endSessionAttempt, prisma, type AttemptLease } from '@repo/db'
import { env } from '../env.ts'
import { runSession } from '../sessions/run.ts'
import { startSandboxCleanup } from '../sandbox/manager.ts'
import { readAttemptControls, renewAttemptLeases, runWithAttempt } from './attempt.ts'
import { log } from './log.ts'

const POLL_INTERVAL_MS = 1_000
const LEASE_MS = 120_000
const RENEW_INTERVAL_MS = 15_000
const CONTROL_BATCH_SIZE = 100

interface AttemptControl {
  controller: AbortController
  valid: boolean
}

export class Consumer {
  private readonly workerId: string
  private running = false
  private readonly activeProcesses = new Set<Promise<void>>()
  private readonly controls = new Map<string, AttemptControl>()
  private checkingControls = false
  private nextRenewalAt = Date.now() + RENEW_INTERVAL_MS
  private consumeLoop?: Promise<void>

  constructor(private readonly name = env.WORKER_NAME) {
    this.workerId = `${name}:${randomUUID()}`
  }

  start(): Promise<void> {
    this.running = true
    this.consumeLoop = this.consume()
    return this.consumeLoop
  }

  private async consume(): Promise<void> {
    const legacy = await prisma.session.findFirst({
      where: { status: 'RUNNING', generation: 0 },
      select: { id: true },
    })
    if (legacy)
      throw new Error(
        'Drain legacy workers and settle their running sessions before switching claimers',
      )
    const stopSandboxCleanup = startSandboxCleanup()
    const controlTimer = setInterval(() => void this.pollControls(), POLL_INTERVAL_MS)
    log.info('consumer started', { name: this.name })
    try {
      while (this.running) {
        if (this.activeProcesses.size < env.WORKER_CONCURRENCY) {
          try {
            const claim = await claimSessionAttempt(this.workerId, LEASE_MS)
            if (claim) {
              const process = this.process(claim.lease)
              this.activeProcesses.add(process)
              void process.finally(() => this.activeProcesses.delete(process))
              continue
            }
          } catch {
            log.error('session claim failed', { name: this.name })
          }
        }
        await setTimeout(POLL_INTERVAL_MS)
      }
    } finally {
      await Promise.all(this.activeProcesses)
      clearInterval(controlTimer)
      stopSandboxCleanup()
    }
  }

  private async process(lease: AttemptLease): Promise<void> {
    const controller = new AbortController()
    const control = { controller, valid: true }
    this.controls.set(lease.attemptId, control)
    try {
      await runWithAttempt(
        lease,
        () => control.valid,
        () => runSession(lease.sessionId, controller),
      )
    } catch {
      log.error('session attempt failed', {
        sessionId: lease.sessionId,
        attemptId: lease.attemptId,
      })
    } finally {
      this.controls.delete(lease.attemptId)
      const settled =
        control.valid &&
        (await endSessionAttempt(lease).then(
          () => true,
          () => false,
        ))
      if (!settled) {
        log.error('session attempt requires reconciliation', {
          sessionId: lease.sessionId,
          attemptId: lease.attemptId,
        })
      }
    }
  }

  private async pollControls(): Promise<void> {
    if (this.checkingControls || !this.controls.size) return
    this.checkingControls = true
    const active = [...this.controls].filter(([, control]) => control.valid)
    const renew = Date.now() >= this.nextRenewalAt
    if (renew) this.nextRenewalAt = Date.now() + RENEW_INTERVAL_MS
    try {
      for (let offset = 0; offset < active.length; offset += CONTROL_BATCH_SIZE) {
        const batch = active.slice(offset, offset + CONTROL_BATCH_SIZE)
        if (renew) {
          const renewed = new Set(
            (
              await renewAttemptLeases(
                this.workerId,
                batch.map(([id]) => id),
                LEASE_MS,
              )
            ).map(({ id }) => id),
          )
          for (const [id, control] of batch) {
            if (!renewed.has(id)) {
              control.valid = false
              control.controller.abort()
            }
          }
        }
        const pending = batch.filter(([, control]) => !control.controller.signal.aborted)
        if (!pending.length) continue
        const rows = await readAttemptControls(
          this.workerId,
          pending.map(([id]) => id),
        )
        const controls = new Map(rows.map((row) => [row.id, row.shouldStop]))
        for (const [id, control] of pending) {
          const shouldStop = controls.get(id)
          if (shouldStop === undefined) control.valid = false
          if (shouldStop !== false) control.controller.abort()
        }
      }
    } catch {
      for (const [, control] of active) {
        control.valid = false
        control.controller.abort()
      }
    } finally {
      this.checkingControls = false
    }
  }

  stop(): void {
    this.running = false
  }

  async close(): Promise<void> {
    this.stop()
    await this.consumeLoop?.catch(() => {})
    await Promise.all(this.activeProcesses)
  }
}
