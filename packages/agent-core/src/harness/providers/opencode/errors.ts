import { ProviderError, classifyProviderError } from '../../provider.ts'

// Only these messages may reach the session event log. Upstream response bodies
// can contain credentials, workspace URLs and user data.
export function toProviderError(error: unknown): ProviderError {
  const { status, codes, isContextOverflow, isRateLimit } = classifyProviderError(error)
  const detail = error instanceof Error ? error.message : ''
  if (
    status === 402 ||
    codes.some((code) => /insufficient_quota|billing|credit_balance/.test(code)) ||
    /payment method|subscription ended|insufficient credits|billing limit/i.test(detail)
  ) {
    return new ProviderError(
      'auth',
      'The model provider requires payment or more credits. Check billing or start a new session with another model.',
      status,
    )
  }
  if (
    status === 401 ||
    status === 403 ||
    codes.some((code) => /invalid_api_key|authentication_error/i.test(code))
  ) {
    return new ProviderError(
      'auth',
      'The provider denied access. Check the API key, model permissions and subscription.',
      status,
    )
  }
  if (status === 404 || codes.includes('model_not_found')) {
    return new ProviderError(
      'unknown',
      'This model is unavailable. Start a new session with another model.',
      status,
    )
  }
  if (isContextOverflow)
    return new ProviderError(
      'context-overflow',
      'The conversation exceeded the model context window. Start a shorter session.',
      status,
    )
  if (isRateLimit)
    return new ProviderError(
      'rate-limit',
      'The provider rate limit was reached. Retry later or choose another model.',
      status,
    )
  if (status && status >= 500)
    return new ProviderError(
      'server',
      'The model provider is temporarily unavailable. Retry later.',
      status,
    )
  return new ProviderError(
    'unknown',
    'The model request failed. Check the provider configuration and try again.',
    status,
  )
}
