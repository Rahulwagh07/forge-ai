import 'dotenv/config'
import { beginRunnerDrain, prisma, retireDrainedRunner } from '@repo/db'
import { loadFirecrackerWorker } from './sandbox/firecracker.ts'

async function main() {
  const keyFile = process.argv[2]
  if (!keyFile || process.argv.length !== 3)
    throw new Error('Pass the path to the runner drain key')
  const host = loadFirecrackerWorker()
  if (!host) throw new Error('Firecracker runner configuration required')
  if (!(await beginRunnerDrain(host.runner)))
    throw new Error('No matching enrolled boot or the enrollment is busy')
  const inventory = await host.drain(keyFile)
  if (
    inventory.active_attempts ||
    inventory.cleaning_attempts ||
    !(await retireDrainedRunner(host.runner))
  ) {
    console.log('Runner draining. Retry after the outstanding reservations have ended.')
    process.exitCode = 2
    return
  }
  console.log('Runner boot retired after confirmed cleanup.')
}
main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : 'Runner drain failed')
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
