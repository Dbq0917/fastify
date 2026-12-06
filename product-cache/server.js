'use strict'

const Fastify = require('fastify')
const pageCachePlugin = require('./index')

const products = new Map([
  ['sku-1', { id: 'sku-1', name: 'tea', price: 1200 }],
  ['sku-2', { id: 'sku-2', name: 'cup', price: 3500 }]
])

const dbStats = { reads: 0, writes: 0 }

function readProductFromDb (id) {
  dbStats.reads += 1
  return products.get(id)
}

function buildApp (cacheOptions = {}) {
  const app = Fastify({ logger: false })
  app.register(pageCachePlugin, {
    prefix: 'demo:product',
    maxEntriesPerWrite: 50,
    maxWriteDelayMs: 100,
    ...cacheOptions
  })

  app.get('/products/:id', async (request, reply) => {
    const { id } = request.params
    const url = request.url
    const product = await app.pageCache.getOrLoad(url, () => readProductFromDb(id))
    if (!product) {
      return reply.code(404).send({ error: 'product not found' })
    }
    return { data: product, cached: true }
  })

  app.put('/products/:id', async (request, reply) => {
    const { id } = request.params
    const body = request.body ?? {}
    const current = products.get(id) ?? { id }
    const updated = { ...current, ...body, id }
    products.set(id, updated)
    dbStats.writes += 1
    await app.pageCache.invalidate(`/products/${id}`)
    reply.code(200)
    return { data: updated }
  })

  app.get('/stats', async () => ({ db: dbStats, cache: app.pageCache.stats }))

  return app
}

async function start () {
  const app = buildApp()
  await app.listen({ host: '::', port: process.env.PORT ?? 3000 })
  return app
}

if (require.main === module) {
  start().catch(err => {
    console.error(err)
    process.exit(1)
  })
}

module.exports = { buildApp }
