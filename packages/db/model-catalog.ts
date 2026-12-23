export const legacyModel = 'hoonify:google/gemma-4-31B-it'

const fallbackModels = {
  hoonify: 'hoonify:google/gemma-4-31B-it',
  opencode: 'opencode:mimo-v2.6-flash',
}

export function parseModel(route: string) {
  const match = /^([a-z][a-z0-9_]{0,31}):([A-Za-z0-9][A-Za-z0-9._:/-]{0,159})$/.exec(route)
  if (!match) throw new Error('Invalid model route. Expected provider:model')
  const provider = match[1]!
  const model = match[2]!
  const name = provider === 'opencode' ? 'OpenCode' : provider === 'hoonify' ? 'Hoonify' : provider
  return { route, provider, model, name }
}

export function modelCatalog(config = process.env.FORGE_MODELS) {
  const configured = config?.trim()
  if (configured)
    return [...new Set(configured.split(',').map((entry) => entry.trim()))].map(parseModel)
  const routes = [legacyModel]
  if (process.env.HOONIFY_MODEL) routes.push(`hoonify:${process.env.HOONIFY_MODEL}`)
  if (!routes.some((route) => route.startsWith('hoonify:'))) routes.push(fallbackModels.hoonify)
  if (!routes.some((route) => route.startsWith('opencode:'))) routes.push(fallbackModels.opencode)
  return [...new Set(routes)].map(parseModel)
}
