'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const codec = require('../lib/codec')

test('v2 encode/decode roundtrip keeps the payload intact', () => {
  const payload = { id: 'sku-1', name: 'tea', tags: ['hot', 'fresh'] }
  const document = codec.encode(payload)
  const decoded = codec.decode(document)
  assert.equal(decoded.version, 2)
  assert.deepEqual(decoded.value, payload)
})

test('v1 documents produced by the previous release are still readable', () => {
  const payload = { id: 'sku-2', price: 3500 }
  const document = codec.encode(payload, { version: 1 })
  const decoded = codec.decode(document)
  assert.equal(decoded.version, 1)
  assert.deepEqual(decoded.value, payload)
})

test('legacy headerless JSON documents are recognized', () => {
  const document = Buffer.from(JSON.stringify({ legacy: true }), 'utf8')
  const decoded = codec.decode(document)
  assert.equal(decoded.version, 0)
  assert.deepEqual(decoded.value, { legacy: true })
})

test('a torn write is reported as corrupt instead of crashing the API', () => {
  const document = codec.encode({ id: 'sku-3' })
  const torn = Buffer.concat([document.subarray(0, 20), Buffer.from('garbage')])
  assert.throws(() => codec.decode(torn), codec.CorruptDocumentError)
})

test('a checksum mismatch is reported as corrupt', () => {
  const document = codec.encode({ id: 'sku-4' })
  document[document.length - 1] = document[document.length - 1] ^ 0xff
  assert.throws(() => codec.decode(document), codec.CorruptDocumentError)
})

test('unknown future versions raise a dedicated error', () => {
  const document = Buffer.from(`${codec.MAGIC}|9\n1\n{}\n{}`, 'utf8')
  assert.throws(() => codec.decode(document), codec.UnsupportedVersionError)
})
