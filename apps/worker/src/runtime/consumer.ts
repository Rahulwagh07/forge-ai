import { randomUUID } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'
import {
  claimSessionAttempt,
  endSessionAttempt,
  prisma,
  renewSessionAttempt,
  type AttemptLease,
} from '@repo/db'
import { env } from '../env.ts'
import { runSession } from '../sessions/run.ts'
import { startSandboxCleanup } from '../sandbox/manager.ts'
import { runWithAttempt } from './attempt.ts'
import { log } from './log.ts'

const POLL_INTERVAL_MS = 1_000
const LEASE_MS = 120_000
const RENEW_INTERVAL_MS = 15_000

export class Consumer {
  private readonly workerId: string
  private running = false
  private readonly activeProcesses = new Set<Promise<void>>()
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
      stopSandboxCleanup()
    }
  }

  private async process(lease: AttemptLease): Promise<void> {
    const controller = new AbortController()
    const renew = new AbortController()
    let valid = true
    const heartbeat = this.renew(lease, renew.signal, () => {
      valid = false
      controller.abort()
    })
    try {
      await runWithAttempt(
        lease,
        () => valid,
        () => runSession(lease.sessionId, controller),
      )
    } catch {
      log.error('session attempt failed', {
        sessionId: lease.sessionId,
        attemptId: lease.attemptId,
      })
    } finally {
      renew.abort()
      await heartbeat
      const settled =
        valid &&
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

  private async renew(lease: AttemptLease, signal: AbortSignal, onFailure: () => void) {
    while (!signal.aborted) {
      try {
        await setTimeout(RENEW_INTERVAL_MS, undefined, { signal })
        await renewSessionAttempt(lease, LEASE_MS)
      } catch {
        if (!signal.aborted) onFailure()
        break
      }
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
