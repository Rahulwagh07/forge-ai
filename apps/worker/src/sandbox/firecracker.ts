import { createPrivateKey } from 'node:crypto'
import { constants, closeSync, fstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import {
  RunnerConnection,
  FirecrackerClient,
  FirecrackerSandbox,
  usesFirecracker,
} from '@repo/sandbox'
import { z } from 'zod'
import type { AttemptLease } from '@repo/db'
import { CheckpointStore, checkpointStoreConfig } from './checkpoint-store.ts'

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

export function readProtected(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (
      !stat.isFile() ||
      stat.mode & 0o077 ||
      stat.size > 16_384 ||
      stat.uid !== process.getuid?.()
    ) {
      throw new Error('Firecracker configuration and key files must be private and worker-owned')
    }
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}
