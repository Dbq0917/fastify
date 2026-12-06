'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { FileLease } = require('./file-lease')
const { Keyring } = require('./keyring')
const { TicketLedger } = require('./ledger')
const { maskPhone, maskExpiry, presentTicket, maskSensitive } = require('./mask')
const {
  TICKET_VERSION,
  createTicket,
  decodeTicket,
  verifyTicket,
  verifyLegacyRecord,
  normalizePayload
} = require('./ticket')

const DEFAULT_TICKET_TTL_MS = 15 * 60 * 1000

class DownloadTicketService {
  constructor (options = {}) {
    const stateDir = options.stateDir || options.dir || path.join(process.cwd(), '.download-tickets')

    this.stateDir = stateDir
    this.now = options.now || Date.now
    this.graceMs = options.graceMs ?? 60_000
    this.ticketTtlMs = options.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS
    this.issueWaitMs = options.issueWaitMs ?? 5_000
    this.leaseTtlMs = options.leaseTtlMs ?? 30_000

    this.keyring = options.keyring || new Keyring({
      dir: stateDir,
      file: options.keyringFile,
      graceMs: this.graceMs,
      now: this.now,
      secret: options.secret,
      keyId: options.keyId,
      allowCreate: options.allowCreateKeyring
    })

    this.ledger = options.ledger || new TicketLedger({
      file: options.ledgerFile || path.join(stateDir, 'tickets.ndjson'),
      now: this.now
    })

    this.lease = options.lease || new FileLease({
      dir: path.join(stateDir, 'locks'),
      ttlMs: this.leaseTtlMs,
      now: this.now,
      owner: options.owner
    })

    this._inflight = new Map()
    this.initialized = false
  }

  async init () {
    if (this.initialized) return this
    await fs.mkdir(this.stateDir, { recursive: true })
    await this.keyring.load()
    this.initialized = true
    return this
  }

  async issue (input, options = {}) {
    await this.init()
    const prepared = this._prepareInput(input, options)
    const key = await this.keyring.currentKey(this._time(options))
    if (key == null) throw new Error('no active signing key')

    const ticket = createTicket(prepared, key)
    const payload = decodeTicket(ticket).payload

    return {
      ok: true,
      ticket,
      payload,
      display: presentTicket(payload),
      keyId: key.id
    }
  }

  async rotateKey (options = {}) {
    await this.init()
    return this.keyring.rotate(options)
  }

  async addKey (secret, options = {}) {
    await this.init()
    return this.keyring.addKey(secret, options)
  }

  async currentKey (options = {}) {
    await this.init()
    return this.keyring.currentKey(this._time(options))
  }

  async issueOnce (input, options = {}) {
    await this.init()
    const prepared = this._prepareInput(input, options)
    const orderId = prepared.orderId

    const existing = await this._findReusable(orderId, options, { requireTicket: true })
    if (existing != null) {
      return this._result(existing.record, existing.verdict, true)
    }

    const running = this._inflight.get(orderId)
    if (running != null) return running

    const task = this._issueWithLease(prepared, options)
    this._inflight.set(orderId, task)
    try {
      return await task
    } finally {
      if (this._inflight.get(orderId) === task) this._inflight.delete(orderId)
    }
  }

  async _issueWithLease (prepared, options) {
    const orderId = prepared.orderId
    const acquired = await this.lease.withLease(`ticket:${orderId}`, async () => {
      const reusable = await this._findReusable(orderId, options)
      if (reusable != null) {
        if (reusable.record.ticket === '') {
          const key = await this.keyring.currentKey(this._time(options))
          const ticket = createTicket(reusable.verdict.payload, key)
          const payload = decodeTicket(ticket).payload
          const record = await this.ledger.append({
            orderId,
            ticket,
            phone: payload.phone,
            expiresAt: payload.expiresAt,
            keyId: key.id,
            createdAt: this._time(options)
          })
          return {
            ...this._result(record, { ok: true, payload, keyId: key.id, legacy: true }, false),
            migrated: true
          }
        }
        return this._result(reusable.record, reusable.verdict, true)
      }

      const now = this._time(options)
      const key = await this.keyring.currentKey(now)
      if (key == null) throw new Error('no active signing key')

      const ticket = createTicket(prepared, key)
      const payload = decodeTicket(ticket).payload
      const record = await this.ledger.append({
        orderId,
        ticket,
        phone: payload.phone,
        expiresAt: payload.expiresAt,
        keyId: key.id,
        createdAt: now
      })

      return this._result(record, {
        ok: true,
        payload,
        keyId: key.id,
        legacy: false
      }, false)
    }, {
      waitMs: options.waitMs ?? this.issueWaitMs,
      ttlMs: options.leaseTtlMs ?? this.leaseTtlMs
    })

    if (!acquired.acquired) {
      const late = await this._findReusable(orderId, options, { requireTicket: true })
      if (late != null) {
        return this._result(late.record, late.verdict, true)
      }
      return {
        ok: false,
        reason: 'busy',
        orderId,
        display: { orderId }
      }
    }

    return acquired.value
  }

  async verify (ticket, options = {}) {
    await this.init()
    const keys = await this.keyring.verificationKeys(this._time(options))
    const verdict = verifyTicket(ticket, keys, { now: this._time(options) })

    if (verdict.ok) {
      return {
        ...verdict,
        display: presentTicket(verdict.payload)
      }
    }

    return {
      ...verdict,
      display: verdict.payload == null ? null : presentTicket(verdict.payload)
    }
  }

  async verifyRecord (record, options = {}) {
    await this.init()
    const keys = await this.keyring.verificationKeys(this._time(options))
    return verifyLegacyRecord(record, keys, { now: this._time(options) })
  }

  async findValid (orderId, options = {}) {
    await this.init()
    const records = await this.ledger.readAll()
    const reusable = await this._selectReusable(records, orderId, options)
    if (reusable == null) return null
    return this._result(reusable.record, reusable.verdict, true)
  }

  async _findReusable (orderId, options, settings = {}) {
    const records = await this.ledger.readAll()
    return this._selectReusable(records, orderId, options, settings)
  }

  async _selectReusable (records, orderId, options, settings = {}) {
    const keys = await this.keyring.verificationKeys(this._time(options))
    for (let index = records.length - 1; index >= 0; index--) {
      const record = records[index]
      if (record.orderId !== orderId) continue
      if (settings.requireTicket && record.ticket === '') continue
      const verdict = verifyLegacyRecord(record, keys, { now: this._time(options) })
      if (verdict.ok) return { record, verdict }
    }
    return null
  }

  _result (record, verdict, reused) {
    return {
      ok: true,
      ticket: record.ticket,
      orderId: record.orderId,
      payload: verdict.payload,
      display: presentTicket(verdict.payload),
      keyId: verdict.keyId,
      legacy: verdict.legacy === true,
      reused,
      record
    }
  }

  _prepareInput (input, options) {
    if (input == null || typeof input !== 'object') {
      throw new TypeError('ticket input must be an object')
    }

    const now = this._time(options)
    const expiresAt = input.expiresAt ?? input.expires_at ?? input.expiry ??
      (now + (options.ticketTtlMs ?? this.ticketTtlMs))

    return normalizePayload({
      orderId: input.orderId ?? input.order_id,
      phone: input.phone ?? input.mobile ?? '',
      expiresAt
    })
  }

  _time (options = {}) {
    if (options.now != null) return Number(options.now)
    return typeof this.now === 'function' ? this.now() : Number(this.now)
  }
}

function createTicketService (options) {
  return new DownloadTicketService(options)
}

module.exports = {
  DownloadTicketService,
  createTicketService,
  TICKET_VERSION,
  createTicket,
  decodeTicket,
  verifyTicket,
  verifyLegacyRecord,
  maskPhone,
  maskExpiry,
  maskSensitive,
  presentTicket,
  FileLease,
  Keyring,
  TicketLedger
}
