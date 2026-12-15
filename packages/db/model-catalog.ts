// Public metadata only. A route is stable across retries, resumes and default changes.
export const legacyModel = 'opencode:mimo-v2.6-flash'

export function parseModel(route: string) {
  const match = /^([a-z][a-z0-9_]{0,31}):([A-Za-z0-9][A-Za-z0-9._:/-]{0,159})$/.exec(route)
  if (!match) throw new Error('Invalid model route. Expected provider:model')
  const provider = match[1]!
  const model = match[2]!
  const name = provider === 'opencode' ? 'OpenCode' : provider === 'hoonify' ? 'Hoonify' : provider
  return { route, provider, model, name }
}

export function modelCatalog(config = process.env.FORGE_MODELS) {
  const routes =
    config?.trim() ||
    (process.env.HOONIFY_MODEL ? `hoonify:${process.env.HOONIFY_MODEL}` : legacyModel)
  return [...new Set(routes.split(',').map((entry) => entry.trim()))].map(parseModel)
}
