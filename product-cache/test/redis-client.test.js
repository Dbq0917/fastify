'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { RedisClient, ReplyError } = require('../lib/redis-client')
const { startRedis, waitForReady } = require('./helpers')

test('commands and pipelining run on one connection', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())

  const client = new RedisClient({ path: redis.socket })
  await client.connect()
  context.after(() => client.close())

  assert.equal(await client.command(['PING']), 'PONG')
  await client.command(['SET', 'client:key', 'value'])
  assert.deepEqual(await client.command(['GET', 'client:key']), Buffer.from('value'))

  const replies = await client.pipeline([
    ['SET', 'pipe:1', 'a'],
    ['SET', 'pipe:2', 'b'],
    ['GET', 'pipe:1'],
    ['GET', 'pipe:2']
  ])
  assert.deepEqual(replies, ['OK', 'OK', Buffer.from('a'), Buffer.from('b')])
})

test('redis errors surface as ReplyError without breaking the connection', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())

  const client = new RedisClient({ path: redis.socket })
  await client.connect()
  context.after(() => client.close())

  await assert.rejects(client.command(['SET', 'err:key', 'v', 'PX', 'not-a-number']), ReplyError)
  assert.equal(await client.command(['PING']), 'PONG')
})

test('the client reconnects after redis restarts', async context => {
  const redis = await startRedis()
  context.after(() => redis.destroy())

  const client = new RedisClient({ path: redis.socket, reconnectDelayMs: 50 })
  await client.connect()
  context.after(() => client.close())

  await client.command(['SET', 'reconnect:key', '1'])
  redis.stop()
  await new Promise(resolve => {
    const timer = setInterval(() => {
      if (client.connected === false) {
        clearInterval(timer)
        resolve()
      }
    }, 10)
  })
  await assert.rejects(client.command(['GET', 'reconnect:key']))

  await redis.restart()
  await waitForReady(client)
  assert.equal(await client.command(['PING']), 'PONG')
})
