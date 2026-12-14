import Redis from 'ioredis'

export class PubSub {
  private readonly publisher: Redis
  private readonly subscriber: Redis
  private readonly listeners = new Map<string, Set<(payload: unknown) => void>>()

  constructor(redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6380') {
    this.publisher = new Redis(redisUrl, {
      enableOfflineQueue: false,
      autoResendUnfulfilledCommands: false,
      maxRetriesPerRequest: 0,
      commandTimeout: 300,
    })
    this.subscriber = new Redis(redisUrl, {
      enableOfflineQueue: false,
      autoResubscribe: false,
      maxRetriesPerRequest: 0,
    })
    this.publisher.on('error', () => {})
    this.subscriber.on('error', () => {})
    this.subscriber.on('ready', () => {
      for (const channel of this.listeners.keys()) this.listen(channel)
    })
    this.subscriber.on('message', (channel, message) => {
      const listeners = this.listeners.get(channel)
      if (!listeners) return
      let payload: unknown
      try {
        payload = JSON.parse(message)
      } catch {
        return
      }
      for (const listener of listeners) listener(payload)
    })
  }

  async publish(channel: string, payload: unknown): Promise<void> {
    if (this.publisher.status !== 'ready') return
    await this.publisher.publish(channel, JSON.stringify(payload)).catch(() => {})
  }

  subscribe(channel: string, onMessage: (payload: unknown) => void): () => void {
    let listeners = this.listeners.get(channel)
    if (!listeners) {
      listeners = new Set()
      this.listeners.set(channel, listeners)
      this.listen(channel)
    }
    listeners.add(onMessage)
    return () => {
      if (!listeners.delete(onMessage) || listeners.size) return
      this.listeners.delete(channel)
      if (this.subscriber.status === 'ready') {
        void this.subscriber.unsubscribe(channel).catch(() => {})
      }
    }
  }

  private listen(channel: string) {
    if (this.subscriber.status === 'ready') {
      void this.subscriber.subscribe(channel).catch(() => {})
    }
  }

  async close(): Promise<void> {
    this.publisher.disconnect()
    this.subscriber.disconnect()
  }
}
