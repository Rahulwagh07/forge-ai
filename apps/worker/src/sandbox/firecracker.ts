import { createPrivateKey } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { RunnerConnection, usesFirecracker } from '@repo/sandbox'
import { z } from 'zod'
import { recordRunnerReady, type AttemptLease, type EnrolledRunnerBoot } from '@repo/db'
import { CheckpointStore, checkpointStoreConfig } from './checkpoint-store.ts'
import { readProtected } from './protected-file.ts'
import { reconcileRunner } from '../runtime/reconcile.ts'
import { RunnerFleet, fleetConfigSchema, maxSandboxesPerRunner } from './fleet.ts'

const configSchema = z
  .strictObject({
    runnerId: z.uuid(),
    maxSandboxesPerRunner,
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

function readRunnerConfig(): unknown {
  if (!usesFirecracker()) {
    if (process.env.NODE_ENV === 'production')
      throw new Error('Production workers require SANDBOX_PROVIDER=firecracker')
    return undefined
  }
  const file = process.env.FORGE_FIRECRACKER_CONFIG
  if (process.platform !== 'linux' || !file || !isAbsolute(file)) {
    throw new Error('Firecracker requires Linux and an absolute FORGE_FIRECRACKER_CONFIG path')
  }
  return JSON.parse(readProtected(file))
}

export function loadFirecrackerWorker() {
  return pinnedRunner(readRunnerConfig())
}

function pinnedRunner(config: unknown) {
  if (config === undefined) return null
  const settings = configSchema.parse(config)
  if (settings.instance && !settings.tls)
    throw new Error('EC2 runner enrollment requires mutual TLS')
  const key = createPrivateKey(readProtected(settings.keyFile))
  if (key.asymmetricKeyType !== 'ed25519')
    throw new Error('Firecracker requires an Ed25519 worker key')
  const storage = settings.checkpoints
  if (process.env.NODE_ENV === 'production' && storage?.type !== 's3')
    throw new Error('Production requires S3 checkpoints')
  const checkpointStore = storage && new CheckpointStore(storage)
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
  const runner = {
    runnerId: settings.runnerId,
    bootId: settings.bootId,
    releaseSha256: settings.releaseSha256,
    instance: settings.instance,
    sandboxSlots: settings.maxSandboxesPerRunner,
  }
  let nextReport = 0
  return {
    runner,
    checkpointStore,
    reconcile: () => reconcileRunner({ runner, connection }),
    connectionFor(scope: NonNullable<AttemptLease['firecracker']>) {
      if (
        scope.runnerId !== runner.runnerId ||
        scope.bootId !== runner.bootId ||
        scope.releaseSha256 !== runner.releaseSha256 ||
        scope.endpoint !== undefined
      ) {
        throw new Error('Attempt does not match the configured runner boot')
      }
      return connection
    },
    async claimable() {
      const inventory = await connection.admission(host, release)
      if (performance.now() >= nextReport) {
        const status = await connection.enrollment()
        if (
          status.host.runner_id !== runner.runnerId ||
          status.host.boot_id !== runner.bootId ||
          Buffer.from(status.release_sha256).toString('hex') !== runner.releaseSha256
        ) {
          throw new Error('Enrollment does not match the configured runner boot')
        }
        runner.sandboxSlots = Math.min(settings.maxSandboxesPerRunner, status.sandboxSlots)
        if (!runner.sandboxSlots) return []
        if (!(await recordRunnerReady(runner))) return []
        nextReport = performance.now() + 5000
      }
      const occupied = inventory.active_attempts + inventory.cleaning_attempts
      return occupied < runner.sandboxSlots ? [runner] : []
    },
    drain(drainKeyFile: string) {
      if (!isAbsolute(drainKeyFile)) throw new Error('Drain key path must be absolute')
      const drainKey = createPrivateKey(readProtected(drainKeyFile))
      if (drainKey.asymmetricKeyType !== 'ed25519') throw new Error('Drain key must be Ed25519')
      return connection.drainBoot(host, drainKey)
    },
  }
}

export interface RunnerBackend {
  checkpointStore?: CheckpointStore
  claimable(): Promise<EnrolledRunnerBoot[]>
  connectionFor(scope: NonNullable<AttemptLease['firecracker']>): RunnerConnection
  reconcile(): Promise<boolean>
}

export function loadSandboxBackend(): RunnerBackend | null {
  const config = readRunnerConfig()
  if (config && typeof config === 'object' && 'fleet' in config) {
    const fleet = fleetConfigSchema.parse(config)
    if (process.env.NODE_ENV === 'production' && fleet.checkpoints?.type !== 's3')
      throw new Error('Production requires S3 checkpoints')
    return new RunnerFleet(fleet)
  }
  return pinnedRunner(config)
}
