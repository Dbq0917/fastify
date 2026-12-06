'use strict'

const { RedisClient } = require('./lib/redis-client')
const { PageCache } = require('./lib/page-cache')

async function pageCachePlugin (fastify, options) {
  const redis = options.redis ?? new RedisClient(options.redisOptions ?? {})
  if (redis.connected === false) {
    await redis.connect()
  }

  const cache = new PageCache({
    redis,
    prefix: options.prefix,
    ttlMs: options.ttlMs,
    lockTtlMs: options.lockTtlMs,
    maxEntriesPerWrite: options.maxEntriesPerWrite,
    maxWriteDelayMs: options.maxWriteDelayMs,
    maxLockWaitMs: options.maxLockWaitMs,
    pollIntervalMs: options.pollIntervalMs
  })

  fastify.decorate('pageCache', cache)
  fastify.addHook('onClose', async () => cache.close())
}

pageCachePlugin[Symbol.for('skip-override')] = true

module.exports = pageCachePlugin
module.exports.PageCache = PageCache
module.exports.RedisClient = RedisClient
