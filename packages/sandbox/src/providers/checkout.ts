import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pack } from 'tar-stream'

const MAX_TAR = 8 * 1024 * 1024
const MAX_FILES = 4096
const MAX_GIT_FILE = 32 * 1024 * 1024
const objectId = /^[0-9a-f]{40}$/
const utf8 = new TextDecoder('utf-8', { fatal: true })

export async function prepareReadOnlyCheckout(
  cloneUrl: string,
  branch: string,
  pinnedCommit: string | null,
  signal: AbortSignal,
  onFetched?: () => void,
) {
  const url = new URL(cloneUrl)
  if (
    url.origin !== 'https://github.com' ||
    url.username !== 'x-access-token' ||
    !url.password ||
    !/^\/[\w.-]+\/[\w.-]+\.git$/.test(url.pathname) ||
    url.search ||
    url.hash ||
    (pinnedCommit !== null && !objectId.test(pinnedCommit))
  ) {
    throw new Error('Invalid repository checkout source')
  }
  const token = decodeURIComponent(url.password)
  url.username = ''
  url.password = ''
  const directory = await mkdtemp(join(tmpdir(), 'forge-checkout-'))
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: directory,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PROTOCOL_FROM_USER: '0',
    GIT_ALLOW_PROTOCOL: 'https',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  }

  const git = async (args: string[], limit = 1 << 20, input?: string) => {
    deadline.throwIfAborted()
    const child = spawn(
      '/usr/bin/prlimit',
      [
        `--fsize=${MAX_GIT_FILE}`,
        '--',
        '/usr/bin/git',
        '-c',
        'http.followRedirects=false',
        ...args,
      ],
      { cwd: directory, env, detached: true, stdio: ['pipe', 'pipe', 'ignore'] },
    )
    const stopGit = () => {
      if (!child.pid) return
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // The process group may already have exited.
      }
    }
    const completed = new Promise<number | null>((resolve) => {
      child.once('error', stopGit)
      child.once('close', resolve)
    })
    child.stdin.on('error', stopGit)
    deadline.addEventListener('abort', stopGit, { once: true })
    if (deadline.aborted) stopGit()
    try {
      child.stdin.end(input)
      const chunks: Buffer[] = []
      let length = 0
      for await (const chunk of child.stdout) {
        length += chunk.length
        if (length > limit) {
          stopGit()
          break
        }
        chunks.push(chunk)
      }
      if ((await completed) !== 0 || length > limit)
        throw new Error(`Repository checkout failed (${args[0]})`)
      return Buffer.concat(chunks, length)
    } finally {
      deadline.removeEventListener('abort', stopGit)
    }
  }

  try {
    const ref = `refs/heads/${branch}`
    await git(['check-ref-format', ref])
    await git(['init', '--bare', '--template='])
    await git([
      'fetch',
      '--depth=1',
      '--no-tags',
      '--no-recurse-submodules',
      '--',
      url.href,
      pinnedCommit ?? ref,
    ])
    onFetched?.()
    const commit = (await git(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])).toString().trim()
    if (!objectId.test(commit) || (pinnedCommit && pinnedCommit !== commit)) {
      throw new Error('Repository checkout did not resolve the pinned commit')
    }
    const entries = utf8
      .decode(await git(['ls-tree', '-rzl', '--full-tree', commit]))
      .split('\0')
      .slice(0, -1)
    if (entries.length > MAX_FILES) throw new Error('Checkout exceeds the file count limit')
    let total = 1024
    const files = entries.flatMap((entry) => {
      // The read-only checkout materializes regular files. Symlinks and gitlinks
      // are never expanded into the guest or followed by a trusted host process.
      if (/^(120000|160000) /.test(entry)) return []
      const separator = entry.indexOf('\t')
      const match = /^(100644|100755) blob ([0-9a-f]{40}) +([0-9]+)$/.exec(
        entry.slice(0, separator),
      )
      const path = entry.slice(separator + 1)
      if (!match) {
        throw new Error(`Checkout contains an unsupported Git object mode: ${entry.slice(0, 6)}`)
      }
      if (
        !path ||
        /[\\\p{Cc}]/u.test(path) ||
        path.split('/').some((part) => !part || /^(\.{1,2}|\.git)$/i.test(part))
      ) {
        throw new Error('Checkout contains an unsupported repository entry')
      }
      const size = Number(match[3])
      total += 2048 + Math.ceil(size / 512) * 512 + Buffer.byteLength(path)
      if (!Number.isSafeInteger(size) || total > MAX_TAR)
        throw new Error('Checkout exceeds the size limit')
      return [{ path, mode: match[1] === '100755' ? 0o755 : 0o644, hash: match[2]!, size }]
    })
    const blobs = await git(
      ['cat-file', '--batch'],
      MAX_TAR,
      files.map(({ hash }) => hash + '\n').join(''),
    )
    const originals = new Map<string, Buffer>()
    const tar = pack()
    let offset = 0
    for (const file of files) {
      const header = `${file.hash} blob ${file.size}\n`
      if (blobs.toString('ascii', offset, offset + header.length) !== header) {
        throw new Error('Git returned an unexpected checkout object')
      }
      const start = offset + header.length
      const end = start + file.size
      if (blobs[end] !== 10) throw new Error('Git returned a truncated checkout object')
      originals.set(file.path, blobs.subarray(start, end))
      tar.entry(
        { name: file.path, type: 'file', mode: file.mode, size: file.size },
        blobs.subarray(start, end),
      )
      offset = end + 1
    }
    if (offset !== blobs.length) throw new Error('Git returned excess checkout data')
    tar.finalize()
    const chunks: Buffer[] = []
    for await (const chunk of tar) chunks.push(chunk)
    const archive = Buffer.concat(chunks)
    if (archive.length > MAX_TAR) throw new Error('Checkout exceeds guest transfer limit')
    return { archive, commit, originals }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
