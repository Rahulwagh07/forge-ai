import { z } from 'zod'

const githubId = z.int().positive()

export const installationWebhookSchema = z.object({
  installation: z.object({ id: githubId }),
  action: z.string(),
})

export const installationRepositoriesWebhookSchema = z.object({
  installation: z.object({ id: githubId }),
  repositories_removed: z.array(z.object({ id: githubId })).optional(),
})
