import { execFile } from 'node:child_process'
import { createPrivateKey, type KeyObject } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { recordRunnerReady, type AttemptLease, type EnrolledRunnerBoot } from '@repo/db'
import { RunnerConnection, guestResources, type RunnerTlsEndpoint } from '@repo/sandbox'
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
  connection: RunnerConnection
  runner: EnrolledRunnerBoot
  release: number[]
  ready: boolean
  occupiedSlots: number
  releaseTagged: boolean
  nextProbeAt: number
}

function remainingSlots(member: FleetMember) {
  return (member.runner.sandboxSlots ?? 1) - member.occupiedSlots
}

/** Discovers runner hosts through EC2 and keeps a verified connection per boot. */
export class RunnerFleet {
  private readonly members = new Map<string, FleetMember>()
  private signingKey?: KeyObject
  private refreshing?: Promise<void>
  private lastDiscovery = 0
  readonly checkpointStore?: CheckpointStore

  constructor(private readonly config: FleetConfig) {
    if (config.checkpoints) this.checkpointStore = new CheckpointStore(config.checkpoints)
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
      .filter((member) => member.ready && remainingSlots(member) > 0)
      .sort((left, right) => remainingSlots(left) - remainingSlots(right))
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
        await this.refreshInstance(instance.InstanceId, endpoint)
      }
      for (const id of this.members.keys()) if (!seen.has(id)) this.members.delete(id)
      return
    }
    await Promise.all([...this.members.values()].map((m) => this.probe(m)))
  }

  private async refreshInstance(instanceId: string, endpoint: string) {
    const existing = this.members.get(instanceId)
    const sameEndpoint = existing?.endpoint === endpoint
    if (sameEndpoint) {
      if (await this.probe(existing)) return
      // Keep the old cleanup connection until a new boot is confirmed.
      const status = await existing.connection.enrollment().catch(() => undefined)
      if (!status || status.host.boot_id === existing.runner.bootId) return
    }

    const member = await this.connect(instanceId, endpoint).catch((error) => {
      log.warn('runner enrollment probe failed', {
        instance: instanceId,
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    })
    if (member) this.members.set(instanceId, member)
    else if (!sameEndpoint) this.members.delete(instanceId)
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
    const { host, capacity } = status
    const runner: EnrolledRunnerBoot = {
      runnerId: host.runner_id,
      bootId: host.boot_id,
      releaseSha256,
      endpoint,
      sandboxSlots: Math.min(
        this.config.fleet.maxSandboxesPerRunner,
        Math.floor(capacity.vcpus / guestResources.vcpus),
        Math.floor(capacity.memory_mib / guestResources.memory_mib),
        Math.floor(capacity.workspace_bytes / guestResources.workspace_bytes),
      ),
      instance: {
        account: this.config.fleet.account,
        region: this.config.fleet.region,
        id: instanceId,
      },
    }
    const member = {
      instanceId,
      endpoint,
      connection,
      runner,
      release: [...status.release_sha256],
      ready: false,
      occupiedSlots: 0,
      releaseTagged: false,
      nextProbeAt: 0,
    }
    // Retain the connection for cleanup even when admission is unavailable.
    await this.probe(member)
    return member
  }

  /** Returns false only when the runner could not be reached or rejected the probe. */
  private async probe(member: FleetMember): Promise<boolean> {
    if (member.runner.sandboxSlots === 0) return false
    if (member.nextProbeAt > Date.now()) return member.ready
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
      if (member.ready) log.warn('runner admission unavailable', { instance: member.instanceId })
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

  connectionFor(scope: NonNullable<AttemptLease['firecracker']>) {
    const member = [...this.members.values()].find(
      ({ runner }) =>
        runner.runnerId === scope.runnerId &&
        runner.bootId === scope.bootId &&
        runner.releaseSha256 === scope.releaseSha256 &&
        runner.endpoint === scope.endpoint,
    )
    if (!member) throw new Error('Firecracker attempt does not match a discovered runner')
    return member.connection
  }

  async reconcile() {
    let recovered = false
    for (const member of this.members.values()) {
      try {
        if (await reconcileRunner(member)) recovered = true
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
