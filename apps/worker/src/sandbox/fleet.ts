import { execFile } from 'node:child_process'
import { createPrivateKey, type KeyObject } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { recordRunnerReady, type EnrolledRunnerBoot } from '@repo/db'
import {
  FirecrackerClient,
  FirecrackerSandbox,
  RunnerConnection,
  guestResources,
  type RunnerTlsEndpoint,
} from '@repo/sandbox'
import { z } from 'zod'
import { log } from '../runtime/log.ts'
import { reconcileRunner } from '../runtime/reconcile.ts'
import { readProtected } from './protected-file.ts'
import { CheckpointStore, checkpointStoreConfig } from './checkpoint-store.ts'

const exec = promisify(execFile)

export const fleetConfigSchema = z.strictObject({
  fleet: z.strictObject({
    account: z.string().regex(/^\d{12}$/),
    region: z.string().regex(/^[a-z0-9-]{3,24}$/),
    awsCli: z.string().refine(isAbsolute),
    port: z.number().int().min(1).max(65535),
    maxSandboxesPerRunner: z.number().int().min(1).max(128).default(1),
    instanceFilters: z
      .array(z.string().regex(/^Name=[A-Za-z0-9:_-]+,Values=[A-Za-z0-9:_,.*-]+$/))
      .min(1),
  }),
  tls: z.strictObject({
    caFile: z.string().refine(isAbsolute),
    certFile: z.string().refine(isAbsolute),
    keyFile: z.string().refine(isAbsolute),
  }),
  workerKeyFile: z.string().refine(isAbsolute),
  approvedReleases: z.array(z.string().regex(/^[0-9a-f]{64}$/)).min(1),
  checkpoints: checkpointStoreConfig.optional(),
})

export type FleetConfig = z.infer<typeof fleetConfigSchema>

const instancesSchema = z.object({
  Reservations: z.array(
    z.object({
      Instances: z.array(
        z.object({
          InstanceId: z.string().regex(/^i-[0-9a-f]{17}$/),
          PrivateIpAddress: z.ipv4().optional(),
          PrivateDnsName: z.string().optional(),
          State: z.object({ Name: z.string() }),
        }),
      ),
    }),
  ),
})

interface FleetMember {
  instanceId: string
  endpoint: string
  tls: RunnerTlsEndpoint
  connection: RunnerConnection
  runner: EnrolledRunnerBoot
  release: number[]
  ready: boolean
  occupiedSlots: number
  releaseTagged: boolean
  nextProbeAt: number
}

/** Discovers runner hosts through EC2 and keeps a verified connection per boot. */
export class RunnerFleet {
  private readonly members = new Map<string, FleetMember>()
  private signingKey?: KeyObject
  private refreshing?: Promise<void>
  private lastDiscovery = 0
  readonly checkpointStore?: CheckpointStore

  constructor(private readonly config: FleetConfig) {
    const storage = config.checkpoints
    this.checkpointStore =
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
  }

  private key() {
    this.signingKey ??= createPrivateKey(readProtected(this.config.workerKeyFile))
    if (this.signingKey.asymmetricKeyType !== 'ed25519')
      throw new Error('Firecracker requires an Ed25519 worker key')
    return this.signingKey
  }

  private tlsMaterial() {
    return {
      ca: readProtected(this.config.tls.caFile),
      cert: readProtected(this.config.tls.certFile),
      key: readProtected(this.config.tls.keyFile),
    }
  }

  private async instances() {
    const args = [
      'ec2',
      'describe-instances',
      '--region',
      this.config.fleet.region,
      '--filters',
      'Name=instance-state-name,Values=running',
      ...this.config.fleet.instanceFilters,
      '--output',
      'json',
      '--no-cli-pager',
    ]
    const response = await exec(this.config.fleet.awsCli, args, {
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
    }).catch(() => {
      throw new Error('Unable to list runner instances')
    })
    return instancesSchema
      .parse(JSON.parse(response.stdout))
      .Reservations.flatMap((r) => r.Instances)
      .filter(
        (i) =>
          i.State.Name === 'running' &&
          i.PrivateDnsName &&
          /^[a-z0-9.-]+\.compute\.internal$/.test(i.PrivateDnsName),
      )
  }

  /** Returns claim descriptors for runners that just reported readiness. */
  async claimable(): Promise<EnrolledRunnerBoot[]> {
    await this.refresh()
    return [...this.members.values()]
      .filter((member) => member.ready)
      .sort(
        (left, right) =>
          (left.runner.sandboxSlots ?? 1) -
          left.occupiedSlots -
          ((right.runner.sandboxSlots ?? 1) - right.occupiedSlots),
      )
      .map((member) => member.runner)
  }

  async refresh() {
    this.refreshing ??= this.doRefresh().finally(() => {
      this.refreshing = undefined
    })
    return this.refreshing
  }

  private async doRefresh() {
    if (Date.now() - this.lastDiscovery >= 15_000) {
      this.lastDiscovery = Date.now()
      const live = await this.instances()
      const seen = new Set<string>()
      for (const instance of live) {
        const host = instance.PrivateDnsName!
        seen.add(instance.InstanceId)
        const endpoint = `https://${host}:${this.config.fleet.port}`
        const existing = this.members.get(instance.InstanceId)
        if (existing && existing.endpoint === endpoint) {
          if (await this.probe(existing)) continue
          // A reboot keeps the private DNS name but changes the boot id, so the
          // stored member's signed admission is rejected forever. Re-enroll to
          // pick up the new boot; recordRunnerReady retires the old boot's
          // attempts. Transient probe failures keep the existing member so
          // reconcile can still attempt cleanup on the recorded boot.
          const rebooted = await existing.connection
            .enrollment()
            .then((status) => status.host.boot_id !== existing.runner.bootId)
            .catch(() => false)
          if (!rebooted) continue
          const member = await this.connect(instance.InstanceId, endpoint).catch((error) => {
            log.warn('runner re-enrollment after reboot failed', {
              instance: instance.InstanceId,
              error: error instanceof Error ? error.message : String(error),
            })
            return undefined
          })
          if (member) this.members.set(instance.InstanceId, member)
          continue
        }
        const member = await this.connect(instance.InstanceId, endpoint).catch((error) => {
          log.warn('runner enrollment probe failed', {
            instance: instance.InstanceId,
            error: error instanceof Error ? error.message : String(error),
          })
          return undefined
        })
        if (member) this.members.set(instance.InstanceId, member)
        else this.members.delete(instance.InstanceId)
      }
      for (const id of this.members.keys()) if (!seen.has(id)) this.members.delete(id)
      return
    }
    await Promise.all([...this.members.values()].map((m) => this.probe(m)))
  }

  private async connect(instanceId: string, endpoint: string): Promise<FleetMember | undefined> {
    const tls: RunnerTlsEndpoint = { url: new URL(endpoint), ...this.tlsMaterial() }
    const connection = new RunnerConnection(tls, this.key())
    const status = await connection.enrollment()
    const releaseSha256 = Buffer.from(status.release_sha256).toString('hex')
    if (!this.config.approvedReleases.includes(releaseSha256)) {
      log.warn('runner release is not approved', { instance: instanceId, releaseSha256 })
      return undefined
    }
    const host = { runner_id: status.host.runner_id, boot_id: status.host.boot_id }
    const release = [...status.release_sha256]
    // A runner that refuses admission (draining or holding unfinished attempts)
    // stays enrolled so reconcile can still reach it for cleanup.
    let admissible = false
    let occupiedSlots = 0
    try {
      const admission = await connection.admission(host, release)
      occupiedSlots = admission.active_attempts + admission.cleaning_attempts
      admissible = true
    } catch (error) {
      log.warn('runner admission unavailable; retaining for cleanup', {
        instance: instanceId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    const runner: EnrolledRunnerBoot = {
      runnerId: host.runner_id,
      bootId: host.boot_id,
      releaseSha256,
      endpoint,
      sandboxSlots: Math.max(
        1,
        Math.min(
          this.config.fleet.maxSandboxesPerRunner,
          Math.floor(status.capacity.vcpus / guestResources.vcpus),
          Math.floor(status.capacity.memory_mib / guestResources.memory_mib),
          Math.floor(status.capacity.workspace_bytes / guestResources.workspace_bytes),
        ),
      ),
      instance: {
        account: this.config.fleet.account,
        region: this.config.fleet.region,
        id: instanceId,
      },
    }
    const recorded = admissible && (await recordRunnerReady(runner))
    if (!recorded) {
      log.warn('runner boot rejected by enrollment records', { instance: instanceId })
    } else {
      await this.tagEnrolled(instanceId, host.boot_id, releaseSha256)
    }
    return {
      instanceId,
      endpoint,
      tls,
      connection,
      runner,
      release,
      ready: admissible && recorded,
      occupiedSlots,
      releaseTagged: recorded,
      nextProbeAt: 0,
    }
  }

  /** Returns false only when the runner could not be reached or rejected the probe. */
  private async probe(member: FleetMember): Promise<boolean> {
    if (member.nextProbeAt > Date.now()) return true
    member.nextProbeAt = Date.now() + 5_000
    try {
      const admission = await member.connection.admission(
        { runner_id: member.runner.runnerId, boot_id: member.runner.bootId },
        member.release,
      )
      const recorded = await recordRunnerReady(member.runner)
      if (recorded && !member.releaseTagged) {
        await this.tagEnrolled(member.instanceId, member.runner.bootId, member.runner.releaseSha256)
        member.releaseTagged = true
      }
      member.occupiedSlots = admission.active_attempts + admission.cleaning_attempts
      member.ready = recorded
      return true
    } catch {
      member.ready = false
      return false
    }
  }

  private async tagEnrolled(instanceId: string, bootId: string, releaseSha256: string) {
    await exec(
      this.config.fleet.awsCli,
      [
        'ec2',
        'create-tags',
        '--region',
        this.config.fleet.region,
        '--resources',
        instanceId,
        '--tags',
        `Key=forge:enrolled-release,Value=${releaseSha256}`,
        `Key=forge:enrolled-boot-id,Value=${bootId}`,
        '--no-cli-pager',
      ],
      { timeout: 15000, maxBuffer: 128 * 1024 },
    )
  }

  createSandbox(lease: {
    attemptId: string
    generation: number
    firecracker?: {
      runnerId: string
      bootId: string
      reservationId: string
      expiresAtMs: number
      releaseSha256: string
      endpoint?: string
    }
  }) {
    const scope = lease.firecracker
    if (!scope) return undefined
    const member = [...this.members.values()].find(
      (m) => m.runner.runnerId === scope.runnerId && m.runner.bootId === scope.bootId,
    )
    if (!member || member.endpoint !== scope.endpoint) {
      throw new Error('Firecracker attempt does not match a discovered runner')
    }
    const client = new FirecrackerClient(member.tls, this.key(), {
      host: { runner_id: member.runner.runnerId, boot_id: member.runner.bootId },
      attempt_id: lease.attemptId,
      reservation_id: scope.reservationId,
      generation: lease.generation,
    })
    return new FirecrackerSandbox(lease.attemptId, client)
  }

  releaseFor(lease: { firecracker?: { releaseSha256: string } }) {
    return lease.firecracker ? [...Buffer.from(lease.firecracker.releaseSha256, 'hex')] : undefined
  }

  async cleanup(
    attemptId: string,
    reservationId: string,
    generation: number,
    runnerId: string,
    bootId: string,
  ) {
    const member = [...this.members.values()].find(
      (m) => m.runner.runnerId === runnerId && m.runner.bootId === bootId,
    )
    if (!member) throw new Error('Runner is no longer reachable for cleanup')
    const client = new FirecrackerClient(member.tls, this.key(), {
      host: { runner_id: runnerId, boot_id: bootId },
      attempt_id: attemptId,
      reservation_id: reservationId,
      generation,
    })
    await client.destroy(attemptId)
  }

  async reconcile() {
    let recovered = false
    for (const member of this.members.values()) {
      const host = {
        runner: { runnerId: member.runner.runnerId, bootId: member.runner.bootId },
        cleanup: (
          attemptId: string,
          reservationId: string,
          generation: number,
          runnerId: string,
          bootId: string,
        ) => this.cleanup(attemptId, reservationId, generation, runnerId, bootId),
      }
      try {
        if (await reconcileRunner(host)) recovered = true
      } catch {
        log.warn('runner cleanup awaiting confirmation', { instance: member.instanceId })
      }
    }
    return recovered
  }

  concurrency() {
    // Total enrolled capacity, including runners busy with attempts; claimable()
    // separately filters to runners that can accept new work.
    return Math.max(
      1,
      [...this.members.values()].reduce(
        (slots, member) => slots + (member.runner.sandboxSlots ?? 1),
        0,
      ),
    )
  }
}

export function parseFleetConfig(file: string): FleetConfig | undefined {
  const raw: unknown = JSON.parse(readProtected(file))
  if (!(raw as { fleet?: unknown })?.fleet) return undefined
  return fleetConfigSchema.parse(raw)
}
