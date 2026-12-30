import { randomUUID } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'
import {
  claimSessionAttempt,
  endSessionAttempt,
  expireQueuedSessions,
  prisma,
  readRunnerDemand,
  type AttemptLease,
} from '@repo/db'
import { env } from '../env.ts'
import { runSession } from '../sessions/run.ts'
import {
  getLocalSandboxHostId,
  startSandboxCleanup,
  startLocalAttemptRecovery,
} from '../sandbox/manager.ts'
import {
  beginAttemptCleanup,
  readAttemptControls,
  renewAttemptLeases,
  runWithAttempt,
} from './attempt.ts'
import { RunnerCapacityError, FirecrackerSandbox } from '@repo/sandbox'
import { loadSandboxBackend, type RunnerBackend } from '../sandbox/firecracker.ts'
import { startCheckpointCleanup } from '../sandbox/checkpoint-cleanup.ts'
import { log } from './log.ts'
import { onSessionQueued } from './events.ts'
import { startFirecrackerTiming, startupNow } from './startup-timing.ts'

const POLL_INTERVAL_MS = 1_000
const LEASE_MS = 120_000
const RENEW_INTERVAL_MS = 15_000
const CONTROL_BATCH_SIZE = 100

interface AttemptControl {
  controller: AbortController
  valid: boolean
  sandbox?: FirecrackerSandbox
}

export class Consumer {
  private readonly backend: RunnerBackend | null = loadSandboxBackend()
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
    const stopSandboxCleanup = this.backend ? undefined : startSandboxCleanup()
    const stopLocalRecovery = this.backend ? undefined : startLocalAttemptRecovery()
    const stopCheckpointCleanup = this.backend?.checkpointStore
      ? startCheckpointCleanup(this.backend.checkpointStore)
      : undefined
    const controlTimer = setInterval(() => void this.pollControls(), POLL_INTERVAL_MS)
    let sweep: Promise<void> | undefined
    const reconcile = () => {
      const backend = this.backend
      if (backend && !sweep)
        sweep = backend
          .reconcile()
          .then((recovered) => {
            if (recovered) wake()
          })
          .catch(() => log.warn('runner cleanup awaiting confirmation'))
          .finally(() => {
            sweep = undefined
          })
    }
    let nextWarning = 0
    let hinted = false
    let waiting: AbortController | undefined
    const hasRoom = () =>
      this.activeProcesses.size <
      Math.min(this.backend?.concurrency() ?? env.WORKER_CONCURRENCY, env.WORKER_CONCURRENCY)
    const wake = () => {
      hinted = true
      if (hasRoom()) waiting?.abort()
    }
    const recoveryTimer = this.backend ? setInterval(reconcile, 10000) : undefined
    let samplingDemand = false
    const demandTimer = setInterval(async () => {
      if (samplingDemand) return
      samplingDemand = true
      try {
        const expired = await expireQueuedSessions()
        if (expired) log.info('queued sessions expired', { expired })
        if (this.backend) {
          const workerFull = this.activeProcesses.size >= env.WORKER_CONCURRENCY
          log.info('runner demand', await readRunnerDemand(workerFull))
        }
      } catch {
        log.warn('queue maintenance unavailable')
      } finally {
        samplingDemand = false
      }
    }, 30_000)
    reconcile()
    const unsubscribe = this.backend && onSessionQueued(wake)
    log.info('consumer started', { name: this.name })
    try {
      while (this.running) {
        hinted = false
        try {
          const runners = this.backend ? await this.backend.claimable() : [undefined]
          if (hasRoom()) {
            for (const runner of runners) {
              if (!this.running) break
              const claimStarted = startupNow()
              const claim = await claimSessionAttempt(
                this.workerId,
                LEASE_MS,
                runner,
                this.backend ? undefined : await getLocalSandboxHostId(),
              )
              if (!claim) continue
              const process = this.process(claim.lease, claimStarted)
              this.activeProcesses.add(process)
              void process.finally(() => {
                this.activeProcesses.delete(process)
                if (this.backend) wake()
              })
              if (!hasRoom()) break
            }
          }
        } catch {
          if (Date.now() >= nextWarning) {
            log.warn('runner admission or session claim unavailable', { name: this.name })
            nextWarning = Date.now() + 30000
          }
        }
        // Redis only shortens this wait; every claim still goes through PostgreSQL.
        if (hinted && hasRoom()) continue
        waiting = new AbortController()
        try {
          await setTimeout(POLL_INTERVAL_MS, undefined, { signal: waiting.signal })
        } catch (error) {
          if (!waiting.signal.aborted) throw error
        } finally {
          waiting = undefined
        }
      }
    } finally {
      clearInterval(recoveryTimer)
      clearInterval(demandTimer)
      await sweep
      unsubscribe?.()
      await Promise.all(this.activeProcesses)
      clearInterval(controlTimer)
      stopSandboxCleanup?.()
      stopLocalRecovery?.()
      await stopCheckpointCleanup?.()
    }
  }

  private async process(lease: AttemptLease, claimStarted: number): Promise<void> {
    const controller = new AbortController()
    const control: AttemptControl = { controller, valid: true }
    let retryPlacement = false
    this.controls.set(lease.attemptId, control)
    try {
      const scope = lease.firecracker
      if (scope) {
        if (!this.backend) throw new Error('Reserved runner sandbox is unavailable')
        const client = this.backend.connectionFor(scope).forAttempt({
          host: { runner_id: scope.runnerId, boot_id: scope.bootId },
          attempt_id: lease.attemptId,
          reservation_id: scope.reservationId,
          generation: lease.generation,
        })
        control.sandbox = new FirecrackerSandbox(lease.attemptId, client)
      }
      const { sandbox } = control
      await runWithAttempt(
        lease,
        () => control.valid,
        () =>
          runSession(
            lease.sessionId,
            controller,
            scope && sandbox
              ? {
                  sandbox,
                  release: [...Buffer.from(scope.releaseSha256, 'hex')],
                  expiresAtMs: scope.expiresAtMs,
                  checkpointStore: this.backend?.checkpointStore,
                  timing: startFirecrackerTiming(lease.sessionId, claimStarted),
                }
              : undefined,
          ),
      )
    } catch (error) {
      retryPlacement = error instanceof RunnerCapacityError
      const report = retryPlacement ? log.warn : log.error
      report(retryPlacement ? 'runner capacity rejected' : 'session attempt failed', {
        sessionId: lease.sessionId,
        attemptId: lease.attemptId,
      })
    } finally {
      this.controls.delete(lease.attemptId)
      const settled = await settleAttempt(lease, control, retryPlacement)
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
          const rows = await renewAttemptLeases(
            this.workerId,
            batch.map(([id]) => id),
            LEASE_MS,
          )
          const renewed = new Map(rows.map(({ id, expiresAt }) => [id, expiresAt]))
          await Promise.all(
            batch.map(async ([id, control]) => {
              const expiry = renewed.get(id)
              if (!expiry) {
                control.valid = false
                control.controller.abort()
                return
              }
              try {
                await control.sandbox?.renew(expiry.getTime())
              } catch {
                control.controller.abort()
              }
            }),
          )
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
    for (const control of this.controls.values()) control.controller.abort()
  }

  async close(): Promise<void> {
    this.stop()
    await this.consumeLoop?.catch(() => {})
    await Promise.all(this.activeProcesses)
  }
}

async function settleAttempt(
  lease: AttemptLease,
  control: AttemptControl,
  retryPlacement: boolean,
) {
  const { sandbox } = control
  if (sandbox && control.valid) {
    try {
      await beginAttemptCleanup(lease)
    } catch {
      // Still destroy the sandbox, but leave settlement to the reconciler.
      control.valid = false
    }
  }

  if (lease.firecracker && !sandbox) return false
  try {
    await sandbox?.destroy()
    if (!control.valid) return false
    await endSessionAttempt(lease, retryPlacement ? 'runner_capacity' : undefined)
    return true
  } catch {
    return false
  }
}
