import { ChatCompletionsProvider, OpenCodeProvider, ProviderError } from '@repo/agent-core'
import { legacyModel, parseModel } from '@repo/db/model-catalog'
import { env } from '../env.ts'

export function createSessionProvider(sessionId: string, route: string | null) {
  const { provider, model } = parseModel(route ?? legacyModel)
  if (provider === 'opencode') {
    return new OpenCodeProvider({
      sessionId,
      model,
      credentials: { OPENCODE_API_KEY: env.OPENCODE_API_KEY },
      baseURL: env.FORGE_E2E_MODEL_URL,
    })
  }
  const prefix = `FORGE_PROVIDER_${provider.toUpperCase()}`
  const baseURL =
    provider === 'hoonify' ? 'https://api.hoonify.ai/v1' : process.env[`${prefix}_BASE_URL`]
  const apiKey = provider === 'hoonify' ? env.HOONIFY_API_KEY : process.env[`${prefix}_API_KEY`]
  if (!apiKey || !baseURL || !baseURL.startsWith('https://')) {
    throw new ProviderError(
      'auth',
      'This model provider is not configured. Contact the workspace operator.',
    )
  }
  return new ChatCompletionsProvider({ model, baseURL, apiKey })
}
