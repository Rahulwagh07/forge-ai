import { constants, closeSync, fstatSync, openSync, readFileSync } from 'node:fs'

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
