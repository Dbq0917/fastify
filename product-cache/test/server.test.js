'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { buildApp } = require('../server')
const { startRedis } = require('./helpers')

test('repeated detail hits hit the database once and updates invalidate the page', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())

  const app = buildApp({ redisOptions: { path: redis.socket } })
  context.after(() => app.close())

  const first = await app.inject({ method: 'GET', url: '/products/sku-1' })
  assert.equal(first.statusCode, 200)
  assert.deepEqual(first.json().data, { id: 'sku-1', name: 'tea', price: 1200 })

  const burst = await Promise.all(
    Array.from({ length: 4 }, () => app.inject({ method: 'GET', url: '/products/sku-1' }))
  )
  assert.ok(burst.every(response => response.statusCode === 200))
  const statsAfterReads = (await app.inject({ method: 'GET', url: '/stats' })).json()
  assert.equal(statsAfterReads.db.reads, 1)

  const update = await app.inject({
    method: 'PUT',
    url: '/products/sku-1',
    payload: { price: 1500 }
  })
  assert.equal(update.statusCode, 200)

  const afterUpdate = await app.inject({ method: 'GET', url: '/products/sku-1' })
  assert.equal(afterUpdate.json().data.price, 1500)
  const finalStats = (await app.inject({ method: 'GET', url: '/stats' })).json()
  assert.equal(finalStats.db.reads, 2)
  assert.equal(finalStats.cache.invalidations, 1)

  const other = await app.inject({ method: 'GET', url: '/products/sku-2' })
  assert.equal(other.statusCode, 200)
  await app.inject({ method: 'GET', url: '/products/sku-2' })
  const untouched = (await app.inject({ method: 'GET', url: '/stats' })).json()
  assert.equal(untouched.db.reads, 3)
})

test('unknown products return 404 without poisoning the cache', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())

  const app = buildApp({ redisOptions: { path: redis.socket } })
  context.after(() => app.close())

  const response = await app.inject({ method: 'GET', url: '/products/missing' })
  assert.equal(response.statusCode, 404)
  assert.deepEqual(response.json(), { error: 'product not found' })
})
