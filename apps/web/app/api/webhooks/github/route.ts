import { NextRequest, NextResponse } from 'next/server'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { prisma } from '@repo/db'
import { env } from '@/env'
import { parseValue, readBoundedBody } from '@/lib/validation'
import {
  installationRepositoriesWebhookSchema,
  installationWebhookSchema,
} from '@/lib/schemas/github-webhook'

const WEBHOOK_BODY_LIMIT = 2 * 1024 * 1024

export async function POST(request: NextRequest) {
  const signature = request.headers.get('x-hub-signature-256')
  if (!signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }
  const body = await readBoundedBody(request, WEBHOOK_BODY_LIMIT)
  if ('error' in body) return body.error
  const expected = createHmac('sha256', env.GITHUB_WEBHOOK_SECRET).update(body.data).digest()
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  const event = request.headers.get('x-github-event')
  if (event !== 'installation' && event !== 'installation_repositories') {
    return NextResponse.json({ ok: true, ignored: true })
  }
  const deliveryId = request.headers.get('x-github-delivery')
  if (!deliveryId || !/^[a-f0-9-]{36}$/i.test(deliveryId)) {
    return NextResponse.json({ error: 'Invalid delivery id' }, { status: 400 })
  }
  let payload: unknown
  try {
    payload = JSON.parse(body.data.toString('utf8'))
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  const parsed =
    event === 'installation'
      ? parseValue(payload, installationWebhookSchema)
      : parseValue(payload, installationRepositoriesWebhookSchema)
  if ('error' in parsed) return parsed.error
  const data = parsed.data

  try {
    const duplicate = await prisma.$transaction(async (tx) => {
      const receipt = await tx.githubWebhookDelivery.createMany({
        data: { id: deliveryId.toLowerCase() },
        skipDuplicates: true,
      })
      if (receipt.count === 0) return true
      const revoke = 'action' in data && (data.action === 'deleted' || data.action === 'suspend')
      const [installation] = await tx.githubInstallation.updateManyAndReturn({
        where: { installationId: String(data.installation.id) },
        data: { revision: { increment: 1 }, ...(revoke ? { revokedAt: new Date() } : {}) },
        select: { id: true },
      })
      if (installation && 'repositories_removed' in data && data.repositories_removed?.length) {
        await tx.repo.updateMany({
          where: {
            installationId: installation.id,
            githubRepoId: { in: data.repositories_removed.map((repo) => BigInt(repo.id)) },
          },
          data: { removedAt: new Date() },
        })
      }
      return false
    })
    return NextResponse.json({ ok: true, duplicate })
  } catch {
    return NextResponse.json({ error: 'Webhook handler failed' }, { status: 500 })
  }
}
