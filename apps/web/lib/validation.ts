import { NextResponse } from 'next/server'
import type { ZodError, ZodType } from 'zod'

export type ParseResult<T> = { data: T } | { error: NextResponse }

function issueResponse(error: ZodError): NextResponse {
  const issues = error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
  }))
  return NextResponse.json({ error: 'Validation failed', issues }, { status: 400 })
}

function parse<T>(value: unknown, schema: ZodType<T>): ParseResult<T> {
  const result = schema.safeParse(value)
  if (!result.success) return { error: issueResponse(result.error) }
  return { data: result.data }
}

export function parseValue<T>(value: unknown, schema: ZodType<T>): ParseResult<T> {
  return parse(value, schema)
}

const JSON_BODY_LIMIT_BYTES = 1024 * 1024

export async function readBoundedBody(request: Request, limit = JSON_BODY_LIMIT_BYTES) {
  const declaredLength = request.headers.get('content-length')
  const tooLarge = () => ({
    error: NextResponse.json({ error: 'Request body too large' }, { status: 413 }),
  })
  if (declaredLength !== null && Number(declaredLength) > limit) return tooLarge()
  if (!request.body) return { data: Buffer.alloc(0) }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return { data: Buffer.concat(chunks, length) }
      length += value.byteLength
      if (length > limit) {
        void reader.cancel().catch(() => {})
        return tooLarge()
      }
      chunks.push(value)
    }
  } catch {
    return { error: NextResponse.json({ error: 'Invalid request body' }, { status: 400 }) }
  } finally {
    reader.releaseLock()
  }
}

export async function parseBody<T>(request: Request, schema: ZodType<T>): Promise<ParseResult<T>> {
  const body = await readBoundedBody(request)
  if ('error' in body) return { error: body.error }
  let raw: unknown
  try {
    raw = JSON.parse(body.data.toString('utf8'))
  } catch {
    return { error: NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }) }
  }
  return parse(raw, schema)
}

export function parseQuery<T>(url: string | URL, schema: ZodType<T>): ParseResult<T> {
  const searchParams = new URL(url.toString()).searchParams
  return parse(Object.fromEntries(searchParams), schema)
}

export function parseParams<T>(params: Record<string, string>, schema: ZodType<T>): ParseResult<T> {
  return parse(params, schema)
}
