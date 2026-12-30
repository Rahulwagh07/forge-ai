import { type KeyObject, randomUUID, sign } from 'node:crypto'
import { type IncomingMessage, request } from 'node:http'
import { request as requestTls } from 'node:https'
import { z } from 'zod'

export interface FirecrackerBinding {
  host: { runner_id: string; boot_id: string }
  attempt_id: string
  reservation_id: string
  generation: number
}

export interface FirecrackerResources {
  vcpus: number
  memory_mib: number
  workspace_bytes: number
}

const VERSION = 1
const GRANT_MS = 25_000
const MAX_FILE = 8 * 1024 * 1024
const MAX_OUTPUT = 1024 * 1024
const MAX_FRAME = 20 * 1024
const EMPTY = Buffer.alloc(0)
const DOMAIN = Buffer.from('forge-firecracker-control-v1\0POST ')

const streamFrame = z.object({
  version: z.literal(VERSION),
  body: z.discriminatedUnion('type', [
    z.object({ type: z.literal('started') }),
    z.object({
      type: z.literal('output'),
      channel: z.enum(['stdout', 'stderr']),
      data: z.array(z.number().int().min(0).max(255)).min(1).max(4096),
    }),
    z.object({
      type: z.literal('exit'),
      code: z.number().int().nullable(),
      signal: z.number().int().nullable(),
      outcome: z.enum(['exited', 'cancelled', 'timed_out']),
      truncated: z.boolean(),
    }),
    z.object({ type: z.literal('error'), reason: z.string() }),
  ]),
})

const drainStatus = z.object({
  version: z.literal(VERSION),
  body: z.object({
    host: z.object({ runner_id: z.string().uuid(), boot_id: z.string().uuid() }),
    active_attempts: z.number().int().nonnegative(),
    cleaning_attempts: z.number().int().nonnegative(),
  }),
})

const enrollmentStatus = z.object({
  version: z.literal(VERSION),
  body: z.object({
    host: z.object({ runner_id: z.string().uuid(), boot_id: z.string().uuid() }),
    release_sha256: z.array(z.number().int().min(0).max(255)).length(32),
    capacity: z.object({
      vcpus: z.number().int().positive(),
      memory_mib: z.number().int().positive(),
      workspace_bytes: z.number().int().positive(),
    }),
  }),
})

class RunnerResponseError extends Error {
  constructor(readonly status: number) {
    super('firecracker runner returned HTTP ' + status)
  }
}

interface CallOptions {
  signal?: AbortSignal
  expiresAtMs?: number
  key?: KeyObject
}

export class RunnerCapacityError extends Error {
  constructor() {
    super('Runner has no remaining sandbox capacity')
  }
}

type CommandExit = Extract<z.infer<typeof streamFrame>['body'], { type: 'exit' }>

export interface FirecrackerCommandOptions {
  operationId?: string
  timeoutMs: number
  signal?: AbortSignal
  onOutput?: (channel: 'stdout' | 'stderr', data: Buffer) => void
}

export const guestResources = {
  vcpus: 1,
  memory_mib: 256,
  workspace_bytes: 128 * 1024 ** 2,
} as const

export interface RunnerTlsEndpoint {
  url: URL
  ca: string
  cert: string
  key: string
}

export class RunnerConnection {
  constructor(
    private readonly endpoint: string | RunnerTlsEndpoint,
    private readonly privateKey: KeyObject,
  ) {
    if (
      typeof endpoint !== 'string' &&
      (endpoint.url.protocol !== 'https:' ||
        endpoint.url.username ||
        endpoint.url.password ||
        endpoint.url.pathname !== '/' ||
        endpoint.url.search ||
        endpoint.url.hash)
    ) {
      throw new Error('Runner TLS endpoint must be an HTTPS origin')
    }
  }
  forAttempt(binding: FirecrackerBinding) {
    return new FirecrackerClient(this.endpoint, this.privateKey, binding)
  }

  async admission(host: FirecrackerBinding['host'], release: readonly number[]) {
    const response = await this.call(
      '/v1/runners/admission',
      { scope: 'admission', host, release_sha256: release, resources: guestResources },
      { signal: AbortSignal.timeout(2000) },
    )
    const inventory = drainStatus.parse(
      JSON.parse((await read(response, MAX_FRAME)).toString('utf8')),
    ).body
    if (inventory.host.runner_id !== host.runner_id || inventory.host.boot_id !== host.boot_id)
      throw new Error('Wrong runner boot')
    return inventory
  }
  /** Boot identity advertised before any attempt reservation exists. */
  async enrollment() {
    const response = await this.call(
      '/v1/runners/enrollment',
      { scope: 'enrollment' },
      { signal: AbortSignal.timeout(2000) },
    )
    const { body } = enrollmentStatus.parse(
      JSON.parse((await read(response, MAX_FRAME)).toString('utf8')),
    )
    const { capacity } = body
    const sandboxSlots = Math.min(
      Math.floor(capacity.vcpus / guestResources.vcpus),
      Math.floor(capacity.memory_mib / guestResources.memory_mib),
      Math.floor(capacity.workspace_bytes / guestResources.workspace_bytes),
    )
    return { ...body, sandboxSlots }
  }
  async drainBoot(
    host: FirecrackerBinding['host'],
    drainKey: KeyObject,
    operationId: string = randomUUID(),
  ) {
    const response = await this.call(
      '/v1/runners/drain',
      {
        scope: 'drain',
        host: host,
        operation_id: operationId,
      },
      { key: drainKey },
    )
    const status = drainStatus.parse(
      JSON.parse((await read(response, MAX_FRAME)).toString('utf8')),
    ).body
    if (status.host.runner_id !== host.runner_id || status.host.boot_id !== host.boot_id)
      throw new Error('Wrong runner boot')
    return status
  }

  protected async call(
    path: string,
    body: object,
    { signal, expiresAtMs, key = this.privateKey }: CallOptions = {},
  ): Promise<IncomingMessage> {
    const bytes = Buffer.from(JSON.stringify({ version: VERSION, body }))
    const now = Date.now()
    if (expiresAtMs !== undefined && (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= now)) {
      throw new Error('invalid or expired firecracker lease')
    }
    const expiry = Math.min(now + GRANT_MS, expiresAtMs ?? Number.MAX_SAFE_INTEGER)
    const timestamp = Buffer.alloc(8)
    timestamp.writeBigUInt64BE(BigInt(expiry))
    const message = Buffer.concat([DOMAIN, Buffer.from(`${path}\0`), timestamp, bytes])
    const signature = sign(null, message, key).toString('hex')
    const deadline = AbortSignal.timeout(expiry - now)
    const target = this.endpoint
    const connection =
      typeof target === 'string'
        ? { socketPath: target }
        : {
            hostname: target.url.hostname,
            port: target.url.port || 443,
            ca: target.ca,
            cert: target.cert,
            key: target.key,
            minVersion: 'TLSv1.3' as const,
            rejectUnauthorized: true,
            agent: false as const,
          }
    const send = typeof target === 'string' ? request : requestTls
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = send(
        {
          ...connection,
          path,
          method: 'POST',
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
          headers: {
            'content-type': 'application/json',
            'content-length': bytes.length,
            'x-forge-expires-ms': expiry,
            'x-forge-signature': signature,
          },
        },
        resolve,
      )
      req.once('error', reject)
      req.end(bytes)
    })
    if (!response.statusCode || response.statusCode >= 300) {
      response.destroy()
      throw new RunnerResponseError(response.statusCode ?? 0)
    }
    return response
  }
}

/** Uses the private runner API for an already issued reservation. */
export class FirecrackerClient extends RunnerConnection {
  // The guest agent serves one operation at a time; queue guest-bound calls so
  // parallel tool batches wait their turn instead of failing with Busy.
  private guestTail: Promise<void> = Promise.resolve()

  constructor(
    endpoint: string | RunnerTlsEndpoint,
    privateKey: KeyObject,
    private readonly binding: FirecrackerBinding,
  ) {
    super(endpoint, privateKey)
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.guestTail.then(operation)
    this.guestTail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
  async create(
    operationId: string,
    releaseSha256: readonly number[],
    resources: FirecrackerResources,
    leaseExpiresMs?: number,
  ) {
    const send = () =>
      this.lifecycle(
        'create',
        operationId,
        { release_sha256: releaseSha256, resources },
        leaseExpiresMs,
      ).catch((error) => {
        if (error instanceof RunnerResponseError && error.status === 429)
          throw new RunnerCapacityError()
        throw error
      })
    try {
      await send()
    } catch (error) {
      // A dropped socket may hide a committed create. Replay the exact intent
      // once, only on the original boot and within its original database lease.
      if (
        error instanceof RunnerCapacityError ||
        error instanceof RunnerResponseError ||
        !leaseExpiresMs ||
        leaseExpiresMs <= Date.now()
      )
        throw error
      const status = await this.inspect().catch((e) => {
        if (e instanceof RunnerResponseError && e.status === 404) return null
        throw e
      })
      if (status && (status.recovery_required || !['booting', 'executing'].includes(status.state)))
        throw error
      await send()
    }
  }

  async inspect() {
    return this.lifecycle('inspect', randomUUID())
  }

  async renew(operationId: string, sequence: number, committedLeaseExpiresMs: number) {
    if (!Number.isSafeInteger(sequence) || sequence <= 0)
      throw new Error('invalid firecracker renewal sequence')
    await this.lifecycle(
      'renew',
      operationId,
      { sequence, lease_expires_ms: committedLeaseExpiresMs },
      committedLeaseExpiresMs,
    )
  }

  async drain(drainKey: KeyObject, operationId: string = randomUUID()) {
    return this.drainBoot(this.binding.host, drainKey, operationId)
  }

  async destroy(operationId: string) {
    await this.lifecycle('destroy', operationId)
  }

  async execute(argv: string[], options: FirecrackerCommandOptions) {
    return this.serialize(() => this.executeNow(argv, options))
  }

  private async executeNow(argv: string[], options: FirecrackerCommandOptions) {
    const operationId = options.operationId ?? randomUUID()
    const response = await this.call(
      '/v1/guest/execute',
      {
        binding: this.binding,
        operation_id: operationId,
        payload: { argv, timeout_ms: options.timeoutMs },
      },
      { signal: options.signal },
    )
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let bytes = 0
    let started = false
    let exit: CommandExit | undefined
    try {
      for await (const line of lines(response)) {
        const frame = streamFrame.parse(JSON.parse(line)).body
        if (frame.type === 'error')
          throw new Error(`firecracker guest operation failed: ${frame.reason}`)
        if (exit || (frame.type === 'started' ? started : !started)) {
          throw new Error('unexpected guest stream frame')
        }
        if (frame.type === 'started') started = true
        if (frame.type === 'output') {
          const chunk = Buffer.from(frame.data)
          bytes += chunk.length
          if (bytes > MAX_OUTPUT) throw new Error('firecracker guest output exceeds limit')
          const target = frame.channel === 'stdout' ? stdout : stderr
          target.push(chunk)
          options.onOutput?.(frame.channel, chunk)
        }
        if (frame.type === 'exit') exit = frame
      }
      if (!exit) throw new Error('firecracker command ended without an exit status')
      return { ...exit, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) }
    } finally {
      response.destroy()
    }
  }

  async upload(path: string, content: Uint8Array, operationId?: string, signal?: AbortSignal) {
    if (content.byteLength > MAX_FILE) throw new Error('firecracker guest upload exceeds limit')
    await this.serialize(() =>
      this.receive(
        '/v1/guest/upload',
        { path, base64: Buffer.from(content).toString('base64') },
        0,
        operationId,
        signal,
      ),
    )
  }

  async download(path: string, signal?: AbortSignal): Promise<Buffer> {
    return this.serialize(() =>
      this.receive('/v1/guest/download', { path }, MAX_FILE, randomUUID(), signal),
    )
  }

  // Cancel and shutdown must reach the guest while another operation is still
  // active, so they bypass the queue.
  async cancel(operationId: string) {
    await this.receive('/v1/guest/cancel', { command: operationId }, 0)
  }

  async shutdown() {
    await this.receive('/v1/guest/shutdown', {}, 0)
  }

  private async lifecycle(
    operation: 'create' | 'destroy' | 'renew' | 'inspect',
    operationId: string,
    data = {},
    expiresAtMs?: number,
  ) {
    const response = await this.call(
      `/v1/attempts/${operation}`,
      {
        binding: this.binding,
        operation_id: operationId,
        action: { operation, ...data },
      },
      { expiresAtMs },
    )
    const body = await read(response, MAX_FRAME)
    const { host, attempt_id, reservation_id, generation } = this.binding
    const status = z
      .object({
        version: z.literal(VERSION),
        body: z.object({
          binding: z.object({
            host: z.object({
              runner_id: z.literal(host.runner_id),
              boot_id: z.literal(host.boot_id),
            }),
            attempt_id: z.literal(attempt_id),
            reservation_id: z.literal(reservation_id),
            generation: z.literal(generation),
          }),
          state: z.enum(['reserved', 'booting', 'executing', 'cleaning', 'ended']),
          recovery_required: z.boolean(),
        }),
      })
      .parse(JSON.parse(body.toString('utf8'))).body
    if (
      operation !== 'inspect' &&
      (status.recovery_required ||
        (operation === 'destroy'
          ? status.state !== 'ended'
          : !['booting', 'executing'].includes(status.state)))
    )
      throw new Error('Unexpected Firecracker lifecycle state')
    return status
  }

  private async receive(
    path: string,
    payload: object,
    limit: number,
    operationId: string = randomUUID(),
    signal?: AbortSignal,
  ) {
    return read(
      await this.call(
        path,
        { binding: this.binding, operation_id: operationId, payload },
        { signal },
      ),
      limit,
    )
  }
}

async function read(response: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const bytes of response) {
      const chunk = Buffer.from(bytes)
      size += chunk.length
      if (size > limit) throw new Error('firecracker runner response exceeds limit')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  } finally {
    response.destroy()
  }
}

async function* lines(response: IncomingMessage) {
  let remaining = EMPTY
  for await (const bytes of response) {
    const chunk = Buffer.from(bytes)
    let start = 0
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      if (remaining.length + end - start > MAX_FRAME)
        throw new Error('firecracker frame exceeds limit')
      yield Buffer.concat([remaining, chunk.subarray(start, end)]).toString('utf8')
      remaining = EMPTY
      start = end + 1
    }
    if (remaining.length + chunk.length - start > MAX_FRAME)
      throw new Error('firecracker frame exceeds limit')
    remaining = Buffer.concat([remaining, chunk.subarray(start)])
  }
  if (remaining.length) throw new Error('incomplete firecracker frame')
}
