import 'server-only'
import type { Prisma } from '@repo/db'
import { NextResponse } from 'next/server'

export async function queueFull(tx: Prisma.TransactionClient, userId: string) {
  const [row] = await tx.$queryRaw<{ full: boolean }[]>`
    SELECT forge_queue_full(${userId}) AS full
  `
  return row?.full !== false
}

export function overloaded() {
  return NextResponse.json(
    { error: 'Session queue full. Wait for a session to start or cancel a queued session.' },
    { status: 429, headers: { 'Retry-After': '10' } },
  )
}
