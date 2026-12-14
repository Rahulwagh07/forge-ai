import { createPrivateKey } from 'node:crypto'
import { isAbsolute } from 'node:path'
import {
  RunnerConnection,
  FirecrackerClient,
  FirecrackerSandbox,
  usesFirecracker,
} from '@repo/sandbox'
import { z } from 'zod'
import { recordRunnerReady, type AttemptLease, type EnrolledRunnerBoot } from '@repo/db'
import { CheckpointStore, checkpointStoreConfig } from './checkpoint-store.ts'
import { readProtected } from './protected-file.ts'
import { reconcileRunner } from '../runtime/reconcile.ts'
import { RunnerFleet, parseFleetConfig } from './fleet.ts'

const configSchema = z
  .strictObject({
    runnerId: z.uuid(),
    bootId: z.uuid(),
    socket: z.string().refine(isAbsolute).optional(),
    tls: z
      .strictObject({
        url: z.url(),
        caFile: z.string().refine(isAbsolute),
        certFile: z.string().refine(isAbsolute),
        keyFile: z.string().refine(isAbsolute),
      })
      .optional(),
    releaseSha256: z.string().regex(/^[0-9a-f]{64}$/),
    instance: z
      .strictObject({
        account: z.string().regex(/^\d{12}$/),
        region: z.string().regex(/^[a-z0-9-]{3,24}$/),
        id: z.string().regex(/^i-[a-f0-9]{17}$/),
      })
      .optional(),
    keyFile: z.string().refine(isAbsolute),
    checkpoints: checkpointStoreConfig.optional(),
  })
  .refine(
    (config) => Boolean(config.socket) !== Boolean(config.tls),
    'Configure exactly one runner transport',
  )

export function loadFirecrackerWorker() {
  if (!usesFirecracker()) {
    if (process.env.NODE_ENV === 'production')
      throw new Error('Production workers require SANDBOX_PROVIDER=firecracker')
    return null
  }
  const file = process.env.FORGE_FIRECRACKER_CONFIG
  if (process.platform !== 'linux' || !file || !isAbsolute(file)) {
    throw new Error('Firecracker requires Linux and an absolute FORGE_FIRECRACKER_CONFIG path')
  }
  const settings = configSchema.parse(JSON.parse(readProtected(file)))
  if (settings.instance && !settings.tls)
    throw new Error('EC2 runner enrollment requires mutual TLS')
  const key = createPrivateKey(readProtected(settings.keyFile))
  if (key.asymmetricKeyType !== 'ed25519')
    throw new Error('Firecracker requires an Ed25519 worker key')
  const storage = settings.checkpoints
  if (process.env.NODE_ENV === 'production' && storage?.type !== 's3')
    throw new Error('Production requires S3 checkpoints')
  const checkpointStore =
    storage &&
    new CheckpointStore(
      storage,
      storage.type === 'local'
        ? Buffer.from(
            z
              .string()
              .regex(/^[0-9a-f]{64}$/)
              .parse(readProtected(storage.keyFile).trim()),
            'hex',
          )
        : undefined,
    )
  const tls = settings.tls
  const endpoint = tls
    ? {
        url: new URL(tls.url),
        ca: readProtected(tls.caFile),
        cert: readProtected(tls.certFile),
        key: readProtected(tls.keyFile),
      }
    : settings.socket!
  const connection = new RunnerConnection(endpoint, key)
  const host = { runner_id: settings.runnerId, boot_id: settings.bootId }
  const release = [...Buffer.from(settings.releaseSha256, 'hex')]
  return {
    drain(drainKeyFile: string) {
      if (!isAbsolute(drainKeyFile)) throw new Error('Drain key path must be absolute')
      const drainKey = createPrivateKey(readProtected(drainKeyFile))
      if (drainKey.asymmetricKeyType !== 'ed25519') throw new Error('Drain key must be Ed25519')
      return connection.drainBoot(host, drainKey)
    },
    async available() {
      const inventory = await connection.admission(host, release)
      return !inventory.active_attempts && !inventory.cleaning_attempts
    },
    checkpointStore,
    runner: {
      runnerId: settings.runnerId,
      bootId: settings.bootId,
      releaseSha256: settings.releaseSha256,
      instance: settings.instance,
    },
    release,
    async cleanup(attemptId: string, reservationId: string, generation: number) {
      const client = new FirecrackerClient(endpoint, key, {
        host: { runner_id: settings.runnerId, boot_id: settings.bootId },
        attempt_id: attemptId,
        reservation_id: reservationId,
        generation,
      })
      await client.destroy(attemptId)
    },
    createSandbox(lease: AttemptLease) {
      if (
        !lease.firecracker ||
        lease.firecracker.runnerId !== settings.runnerId ||
        lease.firecracker.bootId !== settings.bootId
      ) {
        throw new Error('Firecracker attempt does not reserve the configured runner boot')
      }
      const client = new FirecrackerClient(endpoint, key, {
        host: { runner_id: settings.runnerId, boot_id: settings.bootId },
        attempt_id: lease.attemptId,
        reservation_id: lease.firecracker.reservationId,
        generation: lease.generation,
      })
      return new FirecrackerSandbox(lease.attemptId, client)
    },
  }
}

export { readProtected }

export interface RunnerBackend {
  checkpointStore?: CheckpointStore
  concurrency(): number
  claimable(): Promise<EnrolledRunnerBoot[]>
  createSandbox(lease: AttemptLease): FirecrackerSandbox | undefined
  releaseFor(lease: AttemptLease): number[] | undefined
  cleanup(
    attemptId: string,
    reservationId: string,
    generation: number,
    runnerId: string,
    bootId: string,
  ): Promise<void>
  reconcile(): Promise<boolean>
}

type SingleRunner = NonNullable<ReturnType<typeof loadFirecrackerWorker>>

class SingleRunnerBackend implements RunnerBackend {
  private nextReport = 0
  constructor(private readonly worker: SingleRunner) {}
  get checkpointStore() {
    return this.worker.checkpointStore
  }
  concurrency() {
    return 1
  }
  async claimable() {
    if (!(await this.worker.available())) return []
    if (performance.now() >= this.nextReport) {
      this.nextReport = performance.now() + 5000
      if (!(await recordRunnerReady(this.worker.runner))) return []
    }
    return [this.worker.runner]
  }
  createSandbox(lease: AttemptLease) {
    return lease.firecracker ? this.worker.createSandbox(lease) : undefined
  }
  releaseFor() {
    return this.worker.release
  }
  cleanup(
    attemptId: string,
    reservationId: string,
    generation: number,
    runnerId: string,
    bootId: string,
  ) {
    if (
      runnerId !== this.worker.runner.runnerId ||
      bootId !== this.worker.runner.bootId
    ) {
      return Promise.reject(new Error('Attempt does not belong to the configured runner'))
    }
    return this.worker.cleanup(attemptId, reservationId, generation)
  }
  reconcile() {
    return reconcileRunner({
      runner: this.worker.runner,
      cleanup: (attemptId, reservationId, generation, runnerId, bootId) =>
        this.cleanup(attemptId, reservationId, generation, runnerId, bootId),
    })
  }
}

class FleetBackend implements RunnerBackend {
  constructor(private readonly fleet: RunnerFleet) {}
  get checkpointStore() {
    return this.fleet.checkpointStore
  }
  concurrency() {
    return this.fleet.concurrency()
  }
  claimable() {
    return this.fleet.claimable()
  }
  createSandbox(lease: AttemptLease) {
    return this.fleet.createSandbox(lease)
  }
  releaseFor(lease: AttemptLease) {
    return this.fleet.releaseFor(lease)
  }
  cleanup(
    attemptId: string,
    reservationId: string,
    generation: number,
    runnerId: string,
    bootId: string,
  ) {
    return this.fleet.cleanup(attemptId, reservationId, generation, runnerId, bootId)
  }
  reconcile() {
    return this.fleet.reconcile()
  }
}

/** Loads either a single pinned runner or an EC2-discovered fleet from the same config file. */
export function loadSandboxBackend(): RunnerBackend | null {
  if (!usesFirecracker()) {
    if (process.env.NODE_ENV === 'production')
      throw new Error('Production workers require SANDBOX_PROVIDER=firecracker')
    return null
  }
  const file = process.env.FORGE_FIRECRACKER_CONFIG
  if (process.platform !== 'linux' || !file || !isAbsolute(file)) {
    throw new Error('Firecracker requires Linux and an absolute FORGE_FIRECRACKER_CONFIG path')
  }
  const fleetConfig = parseFleetConfig(file)
  if (fleetConfig) {
    if (process.env.NODE_ENV === 'production' && fleetConfig.checkpoints?.type !== 's3')
      throw new Error('Production requires S3 checkpoints')
    return new FleetBackend(new RunnerFleet(fleetConfig))
  }
  const worker = loadFirecrackerWorker()
  return worker ? new SingleRunnerBackend(worker) : null
}
