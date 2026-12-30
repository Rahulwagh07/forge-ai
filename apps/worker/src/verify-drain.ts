import { createPrivateKey } from 'node:crypto'
import { RunnerConnection } from '@repo/sandbox'
import { z } from 'zod'

const target = z.object({
  hostname: z.string().regex(/^[a-z0-9.-]+\.compute\.internal$/),
  runner_id: z.uuid(),
  boot_id: z.uuid(),
})

async function verifyDrain() {
  const { hostname, ...host } = target.parse(JSON.parse(process.env.FORGE_DRAIN_TARGET ?? ''))
  const key = createPrivateKey(process.env.FORGE_DRAIN_KEY ?? '')
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Invalid drain key')
  const connection = new RunnerConnection(
    {
      url: new URL(`https://${hostname}:${process.env.FORGE_FLEET_PORT}`),
      ca: process.env.FORGE_RUNNER_CA ?? '',
      cert: process.env.FORGE_RUNNER_CERT ?? '',
      key: process.env.FORGE_RUNNER_KEY ?? '',
    },
    key,
  )
  const inventory = await connection.drainBoot(host, key)
  if (inventory.active_attempts || inventory.cleaning_attempts) {
    throw new Error('Runner still occupied')
  }
}

verifyDrain().catch(() => {
  console.error('Could not confirm an empty, drained runner boot')
  process.exitCode = 1
})
