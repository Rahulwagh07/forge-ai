import { configDotenv } from 'dotenv'
configDotenv()

import { PrismaClient } from './generated/prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'

const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL!,
})

const measureQueries = process.env.NODE_ENV !== 'production' && process.env.FORGE_MEASURE_DB === '1'

export const prisma = new PrismaClient({
  adapter,
  log: measureQueries ? [{ emit: 'event', level: 'query' }] : [],
})

if (measureQueries) {
  let calls = 0
  let totalMs = 0
  let maxMs = 0
  prisma.$on('query', ({ duration }) => {
    calls += 1
    totalMs += duration
    maxMs = Math.max(maxMs, duration)
  })
  const flush = () => {
    if (!calls) return
    console.info(
      JSON.stringify({ event: 'db_query_sample', pid: process.pid, calls, totalMs, maxMs }),
    )
    calls = 0
    totalMs = 0
    maxMs = 0
  }
  setInterval(flush, 5000).unref()
  process.once('exit', flush)
}
