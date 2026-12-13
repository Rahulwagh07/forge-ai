import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createConnection, createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const LOOPBACK = '127.0.0.1'

export async function runnerLink(config: { socket: string }) {
  const directory = await mkdtemp(join(tmpdir(), 'forge-runner-link-'))
  const socketPath = join(directory, 'worker.sock')
  const configPath = join(directory, 'worker.json')
  const active = new Set<Socket>()
  let partitioned = false

  function forward(client: Socket, upstream: Socket) {
    const close = () => {
      active.delete(client)
      active.delete(upstream)
      client.destroy()
      upstream.destroy()
    }
    for (const socket of [client, upstream]) {
      active.add(socket)
      socket.on('error', close)
      socket.on('close', close)
    }
    client.pipe(upstream).pipe(client)
  }

  const remote = createServer((client) => {
    if (partitioned) client.destroy()
    else forward(client, createConnection(config.socket))
  })
  const local = createServer((client) => {
    forward(client, createConnection({ host: LOOPBACK, port }))
  })
  let port: number

  async function close() {
    for (const socket of active) socket.destroy()
    await Promise.all(
      [local, remote].map((server) =>
        server.listening
          ? new Promise<void>((resolve) => server.close(() => resolve()))
          : undefined,
      ),
    )
    await rm(directory, { recursive: true, force: true })
  }

  try {
    remote.listen(0, LOOPBACK)
    await once(remote, 'listening')
    const address = remote.address()
    if (!address || typeof address === 'string') throw new Error('Missing TCP relay address')
    port = address.port
    local.listen(socketPath)
    await once(local, 'listening')
    await writeFile(configPath, JSON.stringify({ ...config, socket: socketPath }), { mode: 0o600 })
  } catch (error) {
    await close()
    throw error
  }

  return {
    configPath,
    disconnect() {
      partitioned = true
      for (const socket of active) socket.destroy()
    },
    heal() {
      partitioned = false
    },
    close,
  }
}

export async function databaseLink(connection: URL) {
  if (connection.hostname !== LOOPBACK || !connection.port) {
    throw new Error('The partition fixture requires an isolated loopback database')
  }

  const sockets = new Set<Socket>()
  let partitioned = false
  const server = createServer((client) => {
    const upstream = partitioned
      ? undefined
      : createConnection({ host: LOOPBACK, port: Number(connection.port) })
    const pair = upstream ? [client, upstream] : [client]
    for (const socket of pair) {
      sockets.add(socket)
      const dispose = () => {
        for (const peer of pair) {
          sockets.delete(peer)
          peer.destroy()
        }
      }
      socket.on('close', dispose)
      socket.on('error', dispose)
    }
    if (upstream) client.pipe(upstream).pipe(client)
    else client.pause()
  })
  server.listen(0, LOOPBACK)
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No database relay address')
  const url = new URL(connection)
  url.port = String(address.port)

  function dropConnections() {
    for (const socket of sockets) socket.destroy()
  }
  return {
    url: url.href,
    disconnect() {
      partitioned = true
      // Keep the TCP sessions open so the worker receives neither database
      // responses nor an immediate connection error.
      for (const socket of sockets) socket.pause()
    },
    heal() {
      dropConnections()
      partitioned = false
    },
    async close() {
      dropConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
