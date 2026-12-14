import 'dotenv/config'
import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { prisma, retireTerminatedRunner } from '@repo/db'
import { z } from 'zod'
import { loadFirecrackerWorker } from './sandbox/firecracker.ts'

const exec = promisify(execFile)
const lookup = z.object({
  Reservations: z.array(
    z.object({
      OwnerId: z.string(),
      Instances: z.array(
        z.object({ InstanceId: z.string(), State: z.object({ Name: z.string() }) }),
      ),
    }),
  ),
})

async function main() {
  const runner = loadFirecrackerWorker()?.runner
  const cli = process.env.FORGE_AWS_CLI
  if (!runner?.instance || !cli || !isAbsolute(cli))
    throw new Error('An enrolled EC2 runner and an absolute FORGE_AWS_CLI path are required')
  const { account, region, id } = runner.instance
  const response = await exec(
    cli,
    [
      'ec2',
      'describe-instances',
      '--region',
      region,
      '--instance-ids',
      id,
      '--output',
      'json',
      '--no-cli-pager',
    ],
    { timeout: 10000, maxBuffer: 128 * 1024 },
  ).catch(() => {
    throw new Error('Unable to verify EC2 termination')
  })
  const receipt = lookup.parse(JSON.parse(response.stdout))
  const [reservation] = receipt.Reservations
  const [instance] = reservation?.Instances ?? []
  if (
    receipt.Reservations.length !== 1 ||
    reservation?.OwnerId !== account ||
    reservation.Instances.length !== 1 ||
    instance?.InstanceId !== id ||
    instance.State.Name !== 'terminated'
  ) {
    throw new Error('The enrolled EC2 instance has no confirmed termination')
  }
  if (!(await retireTerminatedRunner(runner)))
    throw new Error('No matching enrolled boot could be retired')
  console.log('Runner retired after confirmed EC2 termination.')
}
main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : 'Runner retirement failed')
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
