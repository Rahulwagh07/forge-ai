import { createHash, randomUUID } from 'node:crypto'
import type { CommandResult, SandboxHandle } from '../provider.ts'
import { FirecrackerClient } from './firecracker-client.ts'
import { prepareReadOnlyCheckout } from './checkout.ts'

const REPO = '/workspace/repo'
const FILES = '/bin/busybox'
const TOOL_TIMEOUT_MS = 5_000
const MAX_EDIT_FILES = 128
const MAX_EDIT_BYTES = 4 * 1024 * 1024
const MAX_EDIT_FILE_BYTES = 1024 * 1024

export type FirecrackerPrepareMark =
  | 'checkoutStarted'
  | 'gitFetched'
  | 'archiveReady'
  | 'bootStarted'
  | 'guestReady'
  | 'transferStarted'
  | 'transferFinished'
  | 'workspaceReady'

export class FirecrackerSandbox implements SandboxHandle {
  private mightExist = false
  private ready = false
  private readonly destroyId = randomUUID()
  private renewalSequence = 0
  private destroying?: Promise<void>
  private readonly changes = new Map<string, { bytes: number; digest: string }>()
  private revision = 0
  private writable = false
  private originals = new Map<string, Buffer>()
  private writeUncertain = false

  get workspaceRevision() {
    return this.revision
  }

  enableWorkspaceWrites() {
    this.writable = true
  }

  constructor(
    readonly id: string,
    private readonly client: FirecrackerClient,
  ) {}

  async prepare(
    cloneUrl: string,
    branch: string,
    pinnedCommit: string | null,
    release: number[],
    expiresAtMs: number,
    signal: AbortSignal,
    mark?: (
      stage: FirecrackerPrepareMark,
      sizes?: { archiveBytes: number; transferBytes: number },
    ) => void,
  ) {
    signal.throwIfAborted()
    this.mightExist = true
    const pendingCheckout = new AbortController()
    mark?.('checkoutStarted')
    const checkout = prepareReadOnlyCheckout(
      cloneUrl,
      branch,
      pinnedCommit,
      AbortSignal.any([signal, pendingCheckout.signal]),
      () => mark?.('gitFetched'),
    ).then((prepared) => {
      mark?.('archiveReady')
      return prepared
    })
    mark?.('bootStarted')
    const boot = this.client
      .create(
        randomUUID(),
        release,
        { vcpus: 1, memory_mib: 256, workspace_bytes: 128 * 1024 ** 2 },
        expiresAtMs,
      )
      .then(() => {
        this.ready = true
        mark?.('guestReady')
      })
      .catch((error) => {
        pendingCheckout.abort()
        throw error
      })
    const [bootResult, checkoutResult] = await Promise.allSettled([boot, checkout])
    if (bootResult.status === 'rejected') throw bootResult.reason
    if (checkoutResult.status === 'rejected') throw checkoutResult.reason
    signal.throwIfAborted()
    const { archive, commit, originals } = checkoutResult.value
    this.originals = originals
    const temporary = `.forge-checkout-${randomUUID()}.tar`
    mark?.('transferStarted', { archiveBytes: archive.length, transferBytes: archive.length })
    await this.client.upload(temporary, archive)
    mark?.('transferFinished')
    const extracted = await this.execute(
      [
        '/bin/sh',
        '-c',
        '/bin/busybox tar -xf "$1" && /bin/busybox rm -f -- "$1"',
        'forge-checkout',
        temporary,
      ],
      signal,
    )
    if (extracted.exitCode !== 0) throw new Error('Could not unpack the repository in the guest')
    mark?.('workspaceReady')
    return commit
  }

  async renew(expiresAtMs: number) {
    if (!this.ready || this.destroying) return
    await this.client.renew(randomUUID(), ++this.renewalSequence, expiresAtMs)
  }

  async readFile(path: string): Promise<string> {
    return (await this.client.download(repoPath(path))).toString('utf8')
  }

  async listDir(path: string): Promise<string[]> {
    const result = await this.execute([FILES, 'ls', '-1A', '--', repoPath(path, true)])
    if (result.exitCode !== 0) throw new Error('Could not list repository directory')
    return result.stdout.split('\n').filter(Boolean)
  }

  async search(kind: 'find' | 'grep', pattern: string, path: string, signal?: AbortSignal) {
    const target = `./${repoPath(path, true)}`
    if (kind === 'grep') {
      return this.execute([FILES, 'grep', '-rnm', '100', '-E', '--', pattern, target], signal)
    }
    const result = await this.execute([FILES, 'find', target, '-name', pattern], signal)
    return { ...result, stdout: result.stdout.split('\n').slice(0, 100).join('\n') }
  }

  async runCommand(): Promise<CommandResult> {
    throw new Error('Shell commands are disabled for single-host Firecracker sessions')
  }

  async writeFile(path: string, content: string): Promise<void> {
    if (!this.writable) throw new Error('File writes are disabled for this Firecracker session')
    if (Buffer.byteLength(content) > MAX_EDIT_FILE_BYTES)
      throw new Error('Firecracker checkpoint write limit exceeded')
    await this.applyFile(writablePath(path), Buffer.from(content))
  }

  async captureFiles() {
    if (this.writeUncertain) throw new Error('A Firecracker file write could not be confirmed')
    const signal = AbortSignal.timeout(12_000)
    const files = []
    for (const [path, expected] of this.changes) {
      const data = await this.client.download(path, signal)
      if (data.length !== expected.bytes || fileDigest(data) !== expected.digest) {
        throw new Error('Guest file did not match its confirmed write')
      }
      files.push({ path, data, original: this.originals.get(path) })
    }
    return files
  }

  async restoreFiles(files: { path: string; data: Buffer }[], stopSignal: AbortSignal) {
    if (!this.writable || this.revision !== 0)
      throw new Error('Restore requires a fresh writable Firecracker workspace')
    const names = new Set<string>()
    let bytes = 0
    for (const { path, data } of files) {
      if (path !== writablePath(path) || names.has(path) || data.length > MAX_EDIT_FILE_BYTES) {
        throw new Error('Invalid checkpoint file')
      }
      names.add(path)
      bytes += data.length
    }
    for (const name of names) {
      const components = name.split('/')
      if (
        components.some((_, index) => index > 0 && names.has(components.slice(0, index).join('/')))
      ) {
        throw new Error('Conflicting checkpoint paths')
      }
    }
    if (names.size > MAX_EDIT_FILES || bytes > MAX_EDIT_BYTES)
      throw new Error('Checkpoint exceeds workspace limits')
    const signal = AbortSignal.any([stopSignal, AbortSignal.timeout(15_000)])
    for (const { path, data } of files) await this.applyFile(path, data, signal)
  }

  private async applyFile(path: string, data: Buffer, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (this.writeUncertain) throw new Error('This Firecracker workspace requires recovery')
    const prior = this.changes.get(path)
    const total = [...this.changes.values()].reduce((sum, entry) => sum + entry.bytes, 0)
    if (
      data.length > MAX_EDIT_FILE_BYTES ||
      (!prior && this.changes.size >= MAX_EDIT_FILES) ||
      total - (prior?.bytes ?? 0) + data.length > MAX_EDIT_BYTES
    ) {
      throw new Error('Firecracker checkpoint write limit exceeded')
    }
    const digest = fileDigest(data)
    if (prior?.digest === digest) return
    const slash = path.lastIndexOf('/')
    if (slash >= 0) {
      const result = await this.execute(
        [FILES, 'mkdir', '-p', '--', `./${path.slice(0, slash)}`],
        signal,
      )
      if (result.exitCode !== 0) throw new Error('Could not create repository directory')
    }
    this.revision += 1
    this.writeUncertain = true
    await this.client.upload(path, data, undefined, signal)
    this.changes.set(path, { bytes: data.length, digest })
    this.writeUncertain = false
  }

  destroy(): Promise<void> {
    if (!this.mightExist) return Promise.resolve()
    this.destroying ??= this.client.destroy(this.destroyId).then(
      () => {
        this.mightExist = false
      },
      (error) => {
        this.destroying = undefined
        throw error
      },
    )
    return this.destroying
  }

  private async execute(argv: string[], signal?: AbortSignal): Promise<CommandResult> {
    const operationId = randomUUID()
    try {
      const result = await this.client.execute(argv, {
        operationId,
        timeoutMs: TOOL_TIMEOUT_MS,
        signal,
      })
      return {
        stdout: result.stdout.toString('utf8'),
        stderr: result.stderr.toString('utf8'),
        exitCode: result.outcome === 'exited' && !result.truncated ? (result.code ?? 1) : 1,
      }
    } catch (error) {
      if (signal?.aborted) await this.client.cancel(operationId).catch(() => {})
      throw error
    }
  }
}

function writablePath(path: string) {
  const relative = repoPath(path)
  if (
    Buffer.byteLength(relative) > 768 ||
    /[\\\p{Cc}]/u.test(relative) ||
    relative.split('/').some((part) => /^node_modules$/i.test(part)) ||
    /^\.forge(?:-tool-output|\/tool-output)(?:\/|$)/i.test(relative)
  ) {
    throw new Error('Path is outside the checkpointable workspace')
  }
  return relative
}

function fileDigest(data: Buffer) {
  return createHash('sha256').update(data).digest('hex')
}

function repoPath(path: string, allowRoot = false) {
  if (allowRoot && (path === '.' || path === REPO || path === REPO + '/')) return '.'
  const relative = path.startsWith(REPO + '/') ? path.slice(REPO.length + 1) : path
  if (
    relative.split('/').some((part) => !part || /^(\.{1,2}|\.git)$/i.test(part)) ||
    relative.includes('\0')
  ) {
    throw new Error('Path must be within the repository')
  }
  return relative
}
