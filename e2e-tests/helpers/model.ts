import { createServer } from 'node:http'
import { setTimeout } from 'node:timers/promises'

interface ModelStep {
  text: string
  responseDelayMs?: number
  afterTextDelayMs?: number
  tool: { name: string; input: Record<string, string> }
}

export async function startModelFixture(steps: ModelStep[]) {
  let nextStep = 0
  let completedRequests = 0
  const server = createServer(async (request, response) => {
    if (
      request.method !== 'POST' ||
      request.url !== '/v1/chat/completions' ||
      request.headers.authorization !== 'Bearer forge-e2e-fixture'
    ) {
      response.writeHead(404).end()
      return
    }

    try {
      let body = ''
      for await (const chunk of request) {
        body += chunk.toString()
        if (body.length > 1_000_000) {
          response.writeHead(413).end()
          return
        }
      }
      const { stream, tools } = JSON.parse(body)
      const step = steps[nextStep]
      if (
        !step ||
        stream !== true ||
        !tools?.some(
          (tool: { function?: { name?: string } }) => tool.function?.name === step.tool.name,
        )
      ) {
        response.writeHead(400).end('Unexpected model request')
        return
      }

      nextStep += 1
      const pending = new AbortController()
      response.once('close', () => pending.abort())
      if (step.responseDelayMs) {
        await setTimeout(step.responseDelayMs, undefined, { signal: pending.signal })
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const sendDelta = (delta: object, finishReason: string | null = null) => {
        response.write(
          `data: ${JSON.stringify({
            id: `fixture-${nextStep}`,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        )
      }
      sendDelta({ role: 'assistant', content: step.text })
      if (step.afterTextDelayMs) {
        await setTimeout(step.afterTextDelayMs, undefined, { signal: pending.signal })
      }
      sendDelta({
        tool_calls: [
          {
            index: 0,
            id: `fixture-tool-${nextStep}`,
            type: 'function',
            function: { name: step.tool.name, arguments: JSON.stringify(step.tool.input) },
          },
        ],
      })
      sendDelta({}, 'tool_calls')
      completedRequests += 1
      response.end('data: [DONE]\n\n')
    } catch {
      if (response.destroyed) return
      if (!response.headersSent) response.writeHead(400)
      response.end()
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Model fixture has no TCP address')
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    get requests() {
      return nextStep
    },
    get completedRequests() {
      return completedRequests
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
    },
  }
}
