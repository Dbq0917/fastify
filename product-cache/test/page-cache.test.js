'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { PageCache } = require('../lib/page-cache')
const { RedisClient } = require('../lib/redis-client')
const codec = require('../lib/codec')
const { startRedis, waitFor } = require('./helpers')

async function createCache (redis, options = {}) {
  const client = new RedisClient({ path: redis.socket, reconnectDelayMs: 30 })
  await client.connect()
  const cache = new PageCache({
    redis: client,
    prefix: redis._prefix,
    maxWriteDelayMs: 50,
    maxEntriesPerWrite: 5,
    ...options
  })
  return { client, cache }
}

test('five simultaneous requests for one page run the loader once', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())
  const { cache } = await createCache(redis)

  let loads = 0
  const loader = async () => {
    loads += 1
    await new Promise(resolve => setTimeout(resolve, 30))
    return { id: 'sku-1', name: 'tea' }
  }

  const results = await Promise.all(
    Array.from({ length: 5 }, () => cache.getOrLoad('/products/sku-1', loader))
  )
  assert.equal(loads, 1)
  assert.equal(cache.stats.coalesced, 4)
  assert.ok(results.every(value => value.id === 'sku-1'))
  await cache.close()
})

test('a second machine reads the page without touching the database', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())
  const first = await createCache(redis)

  let loads = 0
  await first.cache.getOrLoad('/products/sku-2', async () => {
    loads += 1
    return { id: 'sku-2' }
  })
  await first.cache.flush()
  await first.cache.close()

  const second = await createCache(redis)
  const value = await second.cache.getOrLoad('/products/sku-2', async () => {
    loads += 1
    return { id: 'sku-2', stale: true }
  })
  assert.deepEqual(value, { id: 'sku-2' })
  assert.equal(loads, 1)
  assert.equal(second.cache.stats.hits, 1)
  await second.cache.close()
})

test('the cache survives an application process restart', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())
  const first = await createCache(redis)
  await first.cache.set('/products/sku-3', { id: 'sku-3' })
  await first.cache.flush()
  await first.cache.close()

  const restarted = await createCache(redis)
  const value = await restarted.cache.getOrLoad('/products/sku-3', async () => {
    throw new Error('database should not be called')
  })
  assert.deepEqual(value, { id: 'sku-3' })
  await restarted.cache.close()
})

test('only the edited page is invalidated; other pages stay cached', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())
  const { cache } = await createCache(redis)

  await cache.set('/products/sku-a', { id: 'sku-a', v: 1 })
  await cache.set('/products/sku-b', { id: 'sku-b', v: 1 })
  await cache.flush()

  const removed = await cache.invalidate('/products/sku-a')
  assert.equal(removed, 1)
  assert.equal(cache.stats.invalidations, 1)

  let aLoads = 0
  let bLoads = 0
  const a = await cache.getOrLoad('/products/sku-a', async () => {
    aLoads += 1
    return { id: 'sku-a', v: 2 }
  })
  const b = await cache.getOrLoad('/products/sku-b', async () => {
    bLoads += 1
    return { id: 'sku-b', v: 2 }
  })
  assert.deepEqual(a, { id: 'sku-a', v: 2 })
  assert.deepEqual(b, { id: 'sku-b', v: 1 })
  assert.equal(aLoads, 1)
  assert.equal(bLoads, 0)
  await cache.close()
})

test('small writes are coalesced into one pipelined flush', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())
  const { client, cache } = await createCache(redis, {
    maxEntriesPerWrite: 3,
    maxWriteDelayMs: 1000
  })

  let pipelineCalls = 0
  const originalPipeline = client.pipeline.bind(client)
  client.pipeline = commands => {
    pipelineCalls += 1
    assert.equal(commands.length, 3)
    return originalPipeline(commands)
  }

  await Promise.all([
    cache.set('/batch/1', { index: 1 }),
    cache.set('/batch/2', { index: 2 }),
    cache.set('/batch/3', { index: 3 })
  ])
  assert.equal(pipelineCalls, 1)
  assert.equal(cache.stats.flushes, 1)
  await cache.close()
})

test('buffered writes are flushed on the delay timer', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())
  const { cache } = await createCache(redis, {
    maxEntriesPerWrite: 100,
    maxWriteDelayMs: 40
  })

  await cache.set('/timer/1', { index: 1 })
  await waitFor(() => cache.stats.flushes === 1)
  assert.equal(cache.stats.flushes, 1)
  await cache.close()
})

test('a corrupt document is evicted and the page is recomputed', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())
  const { client, cache } = await createCache(redis)
  await client.command(['SET', cache._dataKey('/products/sku-corrupt'), 'not-a-valid-document'])

  let loads = 0
  const value = await cache.getOrLoad('/products/sku-corrupt', async () => {
    loads += 1
    return { id: 'sku-corrupt', fresh: true }
  })
  assert.deepEqual(value, { id: 'sku-corrupt', fresh: true })
  assert.equal(loads, 1)
  assert.equal(cache.stats.corrupt, 1)
  assert.equal(cache.stats.evicted, 1)
  await cache.close()
})

test('old v1 documents are still read after the v2 upgrade', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())
  const { client, cache } = await createCache(redis)
  const legacy = codec.encode({ id: 'sku-legacy' }, { version: 1 })
  await client.command(['SET', cache._dataKey('/products/sku-legacy'), legacy])

  const value = await cache.getOrLoad('/products/sku-legacy', async () => {
    throw new Error('loader must not run for a readable legacy document')
  })
  assert.deepEqual(value, { id: 'sku-legacy' })
  assert.equal(cache.stats.hits, 1)
  await cache.close()
})

test('a redis outage fails open instead of breaking the API', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())
  const { client, cache } = await createCache(redis)
  client.close()

  let loads = 0
  const value = await cache.getOrLoad('/products/sku-down', async () => {
    loads += 1
    return { id: 'sku-down' }
  })
  assert.deepEqual(value, { id: 'sku-down' })
  assert.equal(loads, 1)
})

test('only one of two machines computes while a peer holds the lock', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())
  const first = await createCache(redis, {
    lockTtlMs: 5000,
    maxLockWaitMs: 3000,
    pollIntervalMs: 20
  })
  const second = await createCache(redis, {
    lockTtlMs: 5000,
    maxLockWaitMs: 3000,
    pollIntervalMs: 20
  })

  let loads = 0
  const loader = async () => {
    loads += 1
    await new Promise(resolve => setTimeout(resolve, 120))
    return { id: 'shared-page' }
  }

  const [a, b] = await Promise.all([
    first.cache.getOrLoad('/products/shared', loader),
    second.cache.getOrLoad('/products/shared', loader)
  ])
  assert.equal(loads, 1)
  assert.deepEqual(a, { id: 'shared-page' })
  assert.deepEqual(b, { id: 'shared-page' })
  await first.cache.close()
  await second.cache.close()
})

test('a stale lock is reclaimed after the holder disappears', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())
  const { client, cache } = await createCache(redis, {
    lockTtlMs: 120,
    maxLockWaitMs: 2000,
    pollIntervalMs: 20
  })

  const url = '/products/orphan'
  await client.command(['SET', cache._lockKey(url), 'dead-owner', 'PX', '100'])
  let loads = 0
  const value = await cache.getOrLoad(url, async () => {
    loads += 1
    return { id: 'orphan' }
  })
  assert.deepEqual(value, { id: 'orphan' })
  assert.equal(loads, 1)
  await cache.close()
})

test('invalidation discards a buffered old page before it is written', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())
  const { client, cache } = await createCache(redis, {
    maxWriteDelayMs: 5000
  })

  await cache.set('/products/sku-edit', { id: 'sku-edit', v: 1 })
  await cache.invalidate('/products/sku-edit')
  await cache.flush()

  const raw = await client.command(['GET', cache._dataKey('/products/sku-edit')])
  assert.equal(raw, null)
  await cache.close()
})
