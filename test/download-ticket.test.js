'use strict'

const { test } = require('node:test')
const assert = require('node:assert')
const crypto = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

const Fastify = require('../fastify')
const {
  DownloadTicketService,
  createTicket,
  maskPhone,
  maskExpiry,
  maskSensitive,
  presentTicket
} = require('../lib/download-ticket')
const { normalizePayload } = require('../lib/download-ticket/ticket')
const downloadTicketPlugin = require('../lib/download-ticket/plugin')

const NOW = Date.UTC(2026, 4, 20, 8, 0, 0)
const PHONE = '13800138000'

async function tempDir (t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fastify-ticket-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

test('same order produces the same ticket across restarts', async t => {
  const stateDir = await tempDir(t)
  const input = {
    orderId: 'order-1001',
    phone: PHONE,
    expiresAt: NOW + 60_000
  }

  const first = new DownloadTicketService({
    stateDir,
    secret: 'shared-signing-secret',
    now: () => NOW
  })
  await first.init()

  const one = await first.issueOnce(input)
  const two = await first.issueOnce(input)

  assert.strictEqual(one.ticket, two.ticket)
  assert.strictEqual(two.reused, true)

  const restarted = new DownloadTicketService({ stateDir, now: () => NOW })
  await restarted.init()

  const checked = await restarted.verify(one.ticket)
  assert.strictEqual(checked.ok, true)
  assert.strictEqual(checked.payload.orderId, input.orderId)

  const again = await restarted.issueOnce(input)
  assert.strictEqual(again.ticket, one.ticket)
  assert.strictEqual(again.reused, true)
})

test('rotated keys accept old and new tickets during the grace window', async t => {
  const stateDir = await tempDir(t)
  const service = new DownloadTicketService({
    stateDir,
    secret: 'old-secret',
    graceMs: 1_000,
    now: () => NOW
  })
  await service.init()

  const oldTicket = await service.issueOnce({
    orderId: 'order-old',
    phone: PHONE,
    expiresAt: NOW + 300_000
  })

  const newKey = await service.keyring.rotate({
    secret: 'new-secret',
    graceMs: 1_000,
    now: NOW
  })
  assert.notStrictEqual(newKey.id, oldTicket.keyId)

  const oldInGrace = await service.verify(oldTicket.ticket, { now: NOW + 500 })
  assert.strictEqual(oldInGrace.ok, true)

  const newTicket = await service.issueOnce({
    orderId: 'order-new',
    phone: PHONE,
    expiresAt: NOW + 300_000
  }, { now: NOW + 500 })

  const newInGrace = await service.verify(newTicket.ticket, { now: NOW + 500 })
  assert.strictEqual(newInGrace.ok, true)
  assert.strictEqual(newInGrace.keyId, newKey.id)

  const oldAfterGrace = await service.verify(oldTicket.ticket, { now: NOW + 1_500 })
  assert.strictEqual(oldAfterGrace.ok, false)
  assert.strictEqual(oldAfterGrace.reason, 'bad-signature')
})

test('concurrent issuers share one ticket and stale leases are taken over', async t => {
  const stateDir = await tempDir(t)
  const options = {
    stateDir,
    secret: 'shared-lease-secret',
    now: () => NOW,
    leaseTtlMs: 200,
    issueWaitMs: 2_000
  }
  const first = new DownloadTicketService(options)
  const second = new DownloadTicketService(options)
  await first.init()
  await second.init()

  const input = {
    orderId: 'order-concurrent',
    phone: PHONE,
    expiresAt: NOW + 60_000
  }

  const results = await Promise.all([
    first.issueOnce(input),
    second.issueOnce(input)
  ])

  assert.strictEqual(results[0].ticket, results[1].ticket)
  assert.strictEqual(results.filter(result => result.reused === false).length, 1)

  const report = await first.ledger.readReport()
  assert.strictEqual(report.records.filter(record => record.orderId === input.orderId).length, 1)

  const leaseFile = first.lease.fileFor('ticket:order-stale')
  await fs.mkdir(path.dirname(leaseFile), { recursive: true })
  await fs.writeFile(leaseFile, JSON.stringify({
    owner: 'crashed-process',
    token: 'stale',
    expiresAt: 1
  }))

  const taken = await first.issueOnce({
    orderId: 'order-stale',
    phone: PHONE,
    expiresAt: NOW + 60_000
  })
  assert.strictEqual(taken.ok, true)
  assert.strictEqual(taken.ticket.length > 0, true)
})

test('legacy and damaged ledger lines do not hide valid records', async t => {
  const stateDir = await tempDir(t)
  const service = new DownloadTicketService({
    stateDir,
    secret: 'ledger-secret',
    now: () => NOW
  })
  await service.init()

  const key = await service.keyring.currentKey(NOW)
  const plain = await service.issue({
    orderId: 'order-plain',
    phone: PHONE,
    expiresAt: NOW + 60_000
  })

  const legacyPayload = normalizePayload({
    orderId: 'order-legacy',
    phone: PHONE,
    expiresAt: NOW + 60_000,
    keyId: key.id
  })
  const legacySignature = crypto
    .createHmac('sha256', key.secret)
    .update(`${legacyPayload.orderId}|${legacyPayload.phone}|${legacyPayload.expiresAt}`)
    .digest('hex')

  const ledgerFile = path.join(stateDir, 'tickets.ndjson')
  await fs.mkdir(path.dirname(ledgerFile), { recursive: true })
  await fs.writeFile(ledgerFile, [
    plain.ticket,
    '{"orderId":"broken-half"',
    `order-legacy|${PHONE}|${legacyPayload.expiresAt}|${legacySignature}`
  ].join('\n') + '\n{"orderId":"cut-off')

  const report = await service.ledger.readReport()
  assert.strictEqual(report.records.some(record => record.orderId === 'order-plain'), true)
  assert.strictEqual(report.records.some(record => record.orderId === 'order-legacy'), true)
  assert.strictEqual(report.invalid >= 2, true)

  const reusedPlain = await service.issueOnce({
    orderId: 'order-plain',
    phone: PHONE,
    expiresAt: NOW + 60_000
  })
  assert.strictEqual(reusedPlain.ticket, plain.ticket)
  assert.strictEqual(reusedPlain.reused, true)

  const migrated = await service.issueOnce({
    orderId: 'order-legacy',
    phone: PHONE,
    expiresAt: NOW + 60_000
  })
  assert.strictEqual(migrated.ok, true)
  assert.strictEqual(migrated.migrated, true)
  assert.strictEqual(migrated.ticket.length > 0, true)

  const afterAppend = await service.ledger.readReport()
  assert.strictEqual(afterAppend.records.some(record => record.orderId === 'order-legacy' && record.ticket), true)
  assert.strictEqual(afterAppend.records.some(record => record.orderId === 'order-plain'), true)
})

test('a half-written key file falls back to the last complete keyring', async t => {
  const stateDir = await tempDir(t)
  const service = new DownloadTicketService({
    stateDir,
    secret: 'first-secret',
    graceMs: 60_000,
    now: () => NOW
  })
  await service.init()

  const ticket = await service.issueOnce({
    orderId: 'order-keyfile',
    phone: PHONE,
    expiresAt: NOW + 60_000
  })

  await service.keyring.rotate({ secret: 'second-secret', now: NOW })
  await fs.writeFile(path.join(stateDir, 'keyring.json'), '{"keys":[{"id":"half","secret":"')

  const restarted = new DownloadTicketService({ stateDir, now: () => NOW })
  await restarted.init()
  assert.strictEqual(restarted.keyring.recoveredFromBackup, true)

  const checked = await restarted.verify(ticket.ticket, { now: NOW + 10 })
  assert.strictEqual(checked.ok, true)
  assert.strictEqual(checked.keyId, ticket.keyId)
})

test('display values redact phone and exact deadline', () => {
  assert.strictEqual(maskPhone(PHONE), '138****8000')
  assert.strictEqual(maskExpiry(NOW), '2026-05-20')

  const view = presentTicket({
    orderId: 'order-view',
    phone: PHONE,
    expiresAt: NOW + 60_000
  })
  assert.strictEqual(view.phone, '138****8000')
  assert.strictEqual(view.expiresAt, '2026-05-20')
  assert.strictEqual(JSON.stringify(view).includes(PHONE), false)

  const nested = maskSensitive({
    phone: PHONE,
    expiresAt: NOW,
    nested: { mobile: PHONE }
  })
  assert.strictEqual(nested.phone, '138****8000')
  assert.strictEqual(nested.nested.mobile, '138****8000')
})

test('Fastify plugin issues, verifies, and only returns redacted display data', async t => {
  const stateDir = await tempDir(t)
  const app = Fastify()
  await app.register(downloadTicketPlugin, {
    stateDir,
    secret: 'plugin-secret',
    now: () => NOW
  })

  t.after(() => app.close())

  const issued = await app.inject({
    method: 'POST',
    url: '/downloads/tickets',
    payload: {
      orderId: 'order-plugin',
      phone: PHONE,
      expiresAt: NOW + 60_000
    }
  })

  assert.strictEqual(issued.statusCode, 201)
  const body = issued.json()
  assert.strictEqual(body.ok, true)
  assert.strictEqual(body.display.phone, '138****8000')
  assert.strictEqual(body.display.expiresAt, '2026-05-20')
  assert.strictEqual(issued.body.includes(PHONE), false)

  const checked = await app.inject({
    method: 'GET',
    url: `/downloads/tickets/${encodeURIComponent(body.ticket)}`
  })

  assert.strictEqual(checked.statusCode, 200)
  assert.strictEqual(checked.json().display.phone, '138****8000')

  const replacement = body.ticket.endsWith('a') ? 'b' : 'a'
  const tampered = `${body.ticket.slice(0, -1)}${replacement}`
  const rejected = await app.inject({
    method: 'GET',
    url: `/downloads/tickets/${encodeURIComponent(tampered)}`
  })
  assert.strictEqual(rejected.statusCode, 403)

  const created = await createTicket({
    orderId: 'order-direct',
    phone: PHONE,
    expiresAt: NOW + 60_000
  }, { id: 'direct-key', secret: 'direct-secret' })
  assert.strictEqual(typeof created, 'string')
})
