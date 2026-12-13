import { randomUUID } from 'node:crypto'
import type { CommandResult, SandboxHandle } from '../provider.ts'
import { FirecrackerClient } from './firecracker-client.ts'
import { prepareReadOnlyCheckout } from './checkout.ts'

const REPO = '/workspace/repo'
const FILES = '/bin/busybox'
const TOOL_TIMEOUT_MS = 5_000

export class FirecrackerSandbox implements SandboxHandle {
  private mightExist = false
  private ready = false
  private readonly destroyId = randomUUID()
  private renewalSequence = 0
  private destroying?: Promise<void>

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
  ) {
    signal.throwIfAborted()
    this.mightExist = true
    const pendingCheckout = new AbortController()
    const checkout = prepareReadOnlyCheckout(
      cloneUrl,
      branch,
      pinnedCommit,
      AbortSignal.any([signal, pendingCheckout.signal]),
    )
    const boot = this.client
      .create(
        randomUUID(),
        release,
        { vcpus: 1, memory_mib: 256, workspace_bytes: 128 * 1024 ** 2 },
        expiresAtMs,
      )
      .then(() => {
        this.ready = true
      })
      .catch((error) => {
        pendingCheckout.abort()
        throw error
      })
    const [bootResult, checkoutResult] = await Promise.allSettled([boot, checkout])
    if (bootResult.status === 'rejected') throw bootResult.reason
    if (checkoutResult.status === 'rejected') throw checkoutResult.reason
    signal.throwIfAborted()
    const { archive, commit } = checkoutResult.value
    const temporary = `.forge-checkout-${randomUUID()}.tar`
    await this.client.upload(temporary, archive)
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
    throw new Error('Shell commands are disabled for read-only Firecracker sessions')
  }

  async writeFile(): Promise<void> {
    throw new Error('File writes are disabled for read-only Firecracker sessions')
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
