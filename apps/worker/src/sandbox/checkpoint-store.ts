import { execFile } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdtemp, open, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { readProtected } from './protected-file.ts'

const exec = promisify(execFile)
export const MAX_CHECKPOINT_BYTES = 6 * 1024 * 1024
const LOCAL_VERSION = 'local-aes-gcm-v1'
const objectKey = /^workspace\/v1\/[0-9a-f]{64}\/[0-9a-f-]{36}$/

export const checkpointStoreConfig = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('local'),
    directory: z.string().refine(isAbsolute),
    keyFile: z.string().refine(isAbsolute),
  }),
  z.strictObject({
    type: z.literal('s3'),
    bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
    owner: z.string().regex(/^\d{12}$/),
    region: z.string().regex(/^[a-z0-9-]+$/),
    kmsKeyArn: z.string().regex(/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[0-9a-f-]+$/),
    cli: z.string().refine(isAbsolute),
  }),
])
type Config = z.infer<typeof checkpointStoreConfig>

export interface CheckpointObject {
  key: string
  version: string
  bytes: number
  sha256: string
}

export function checksum(body: Buffer) {
  return createHash('sha256').update(body).digest('hex')
}

export class CheckpointStore {
  private readonly secret?: Buffer

  constructor(private readonly config: Config) {
    if (config.type !== 'local') return
    if (process.env.NODE_ENV === 'production') throw new Error('Production requires S3 checkpoints')
    const key = readProtected(config.keyFile).trim()
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('Invalid local checkpoint key')
    this.secret = Buffer.from(key, 'hex')
  }

  async put(key: string, body: Buffer): Promise<CheckpointObject> {
    checkKey(key)
    if (body.length < 1 || body.length > MAX_CHECKPOINT_BYTES)
      throw new Error('Checkpoint size limit exceeded')
    const metadata = { key, bytes: body.length, sha256: checksum(body) }
    if (this.config.type === 'local') {
      const root = await this.localDirectory()
      const directory = await mkdtemp(join(root, '.staging-'))
      const file = join(directory, 'object')
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', this.secret!, iv)
      cipher.setAAD(Buffer.from(key))
      const ciphertext = Buffer.concat([
        iv,
        cipher.update(body),
        cipher.final(),
        cipher.getAuthTag(),
      ])
      try {
        await writeFile(file, ciphertext, { flag: 'wx', mode: 0o600, flush: true })
        await link(file, join(root, checksum(Buffer.from(key))))
        const parent = await open(root, constants.O_RDONLY | constants.O_DIRECTORY)
        try {
          await parent.sync()
        } finally {
          await parent.close()
        }
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
      const stored = { ...metadata, version: LOCAL_VERSION }
      await this.get(stored)
      return stored
    }
    const directory = await mkdtemp('/dev/shm/forge-checkpoint-')
    try {
      const path = join(directory, 'object')
      await writeFile(path, body, { mode: 0o600, flag: 'wx' })
      const response = await this.s3('put-object', key, [
        '--body',
        path,
        '--if-none-match',
        '*',
        '--checksum-sha256',
        asBase64(metadata.sha256),
        '--server-side-encryption',
        'aws:kms',
        '--ssekms-key-id',
        this.config.kmsKeyArn,
      ])
      const version = requireVersion(response.VersionId)
      const stored = { ...metadata, version }
      await this.verifyRemote(stored)
      return stored
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }

  async get(object: CheckpointObject): Promise<Buffer> {
    checkKey(object.key)
    if (
      !Number.isInteger(object.bytes) ||
      object.bytes < 1 ||
      object.bytes > MAX_CHECKPOINT_BYTES
    ) {
      throw new Error('Invalid checkpoint metadata')
    }
    let body: Buffer
    if (this.config.type === 'local') {
      if (object.version !== LOCAL_VERSION) throw new Error('Wrong checkpoint storage backend')
      const file = await open(
        join(await this.localDirectory(), checksum(Buffer.from(object.key))),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      )
      try {
        const stat = await file.stat()
        if (
          !stat.isFile() ||
          stat.size !== object.bytes + 28 ||
          stat.mode & 0o077 ||
          stat.uid !== process.getuid?.()
        ) {
          throw new Error('Invalid local checkpoint object')
        }
        const contents = await file.readFile()
        const decipher = createDecipheriv('aes-256-gcm', this.secret!, contents.subarray(0, 12))
        decipher.setAAD(Buffer.from(object.key))
        decipher.setAuthTag(contents.subarray(-16))
        body = Buffer.concat([decipher.update(contents.subarray(12, -16)), decipher.final()])
      } finally {
        await file.close()
      }
    } else {
      await this.verifyRemote(object)
      const directory = await mkdtemp('/dev/shm/forge-checkpoint-')
      try {
        const file = join(directory, 'object')
        await this.s3('get-object', object.key, [
          '--version-id',
          object.version,
          '--range',
          `bytes=0-${object.bytes}`,
          file,
        ])
        if ((await lstat(file)).size !== object.bytes)
          throw new Error('Checkpoint object size mismatch')
        body = await readFile(file)
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
    if (body.length !== object.bytes || checksum(body) !== object.sha256)
      throw new Error('Checkpoint checksum mismatch')
    return body
  }

  async remove(key: string, version: string) {
    checkKey(key)
    if (this.config.type === 's3') {
      await this.s3('delete-object', key, ['--version-id', requireVersion(version)])
    } else {
      if (version !== LOCAL_VERSION) throw new Error('Wrong checkpoint storage backend')
      try {
        await unlink(join(await this.localDirectory(), checksum(Buffer.from(key))))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }

  private async localDirectory() {
    if (this.config.type !== 'local') throw new Error('Wrong checkpoint storage backend')
    const stat = await lstat(this.config.directory)
    if (!stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid?.()) {
      throw new Error('Local checkpoint directory must be private and worker-owned')
    }
    return this.config.directory
  }

  private async verifyRemote(object: CheckpointObject) {
    if (this.config.type !== 's3') throw new Error('Wrong checkpoint storage backend')
    const version = requireVersion(object.version)
    const head = await this.s3('head-object', object.key, [
      '--version-id',
      version,
      '--checksum-mode',
      'ENABLED',
    ])
    if (
      head.VersionId !== version ||
      head.ContentLength !== object.bytes ||
      head.ChecksumSHA256 !== asBase64(object.sha256) ||
      head.ServerSideEncryption !== 'aws:kms' ||
      head.SSEKMSKeyId !== this.config.kmsKeyArn
    ) {
      throw new Error('S3 checkpoint metadata did not match the uploaded object')
    }
  }

  private async s3(
    operation: string,
    key: string,
    args: string[],
  ): Promise<Record<string, unknown>> {
    if (this.config.type !== 's3') throw new Error('Wrong checkpoint storage backend')
    try {
      const { stdout } = await exec(
        this.config.cli,
        [
          's3api',
          operation,
          '--bucket',
          this.config.bucket,
          '--key',
          key,
          '--expected-bucket-owner',
          this.config.owner,
          '--region',
          this.config.region,
          '--no-cli-pager',
          '--output',
          'json',
          ...args,
        ],
        {
          timeout: 10_000,
          maxBuffer: 64 * 1024,
          env: {
            ...process.env,
            AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true',
            AWS_MAX_ATTEMPTS: '1',
          },
        },
      )
      return stdout ? JSON.parse(stdout) : {}
    } catch {
      throw new Error(`S3 checkpoint operation failed (${operation})`)
    }
  }
}

function checkKey(key: string) {
  if (!objectKey.test(key)) throw new Error('Invalid checkpoint object key')
}

function requireVersion(value: unknown) {
  if (
    typeof value !== 'string' ||
    !value ||
    value === 'null' ||
    value === LOCAL_VERSION ||
    value.length > 1024 ||
    /[\x00-\x20\x7f]/.test(value)
  ) {
    throw new Error('S3 checkpoint bucket must return an immutable object version')
  }
  return value
}

function asBase64(hex: string) {
  return Buffer.from(hex, 'hex').toString('base64')
}
