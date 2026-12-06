'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { decodeTicket } = require('./ticket')

const TOKEN_RE = /v\d+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/
const SIGNATURE_RE = /^[A-Za-z0-9_+/=-]{16,}$/

function firstValue (object, names) {
  for (const name of names) {
    if (object[name] != null && object[name] !== '') return object[name]
  }
  return undefined
}

function normalizeExpiryValue (value) {
  if (value == null || value === '') return null
  if (typeof value === 'number' || typeof value === 'bigint') return Number(value)

  const text = String(value).trim()
  if (/^\d{10}$/.test(text)) return Number(text) * 1000
  if (/^-?\d+$/.test(text)) return Number(text)
  return Date.parse(text)
}

function extractToken (value) {
  if (typeof value !== 'string') return ''
  const match = value.match(TOKEN_RE)
  return match ? match[0] : ''
}

function normalizeRecord (input) {
  if (input == null || typeof input !== 'object') return null

  let token = firstValue(input, ['ticket', 'token', 'downloadTicket', 'download_ticket', 'url', 'link'])
  token = extractToken(token) || extractToken(String(token ?? ''))

  const decoded = token ? decodeTicket(token) : null
  const payload = input.payload && typeof input.payload === 'object' ? input.payload : {}

  const orderId = firstValue(input, ['orderId', 'order_id', 'order', 'id']) ??
    firstValue(payload, ['orderId', 'order_id', 'order', 'id']) ??
    decoded?.payload.orderId

  if (orderId == null || String(orderId).trim() === '') return null

  const phone = firstValue(input, ['phone', 'mobile', 'phoneNumber', 'phone_number', 'tel']) ??
    firstValue(payload, ['phone', 'mobile', 'phoneNumber', 'phone_number', 'tel']) ??
    decoded?.payload.phone ??
    ''

  const rawExpires = firstValue(input, [
    'expiresAt', 'expires_at', 'expiry', 'expires', 'deadline', 'validUntil', 'valid_until'
  ]) ??
    firstValue(payload, ['expiresAt', 'expires_at', 'expiry', 'expires', 'deadline']) ??
    decoded?.payload.expiresAt

  const expiresAt = normalizeExpiryValue(rawExpires)
  if (!Number.isFinite(expiresAt)) return null

  const signature = String(firstValue(input, ['signature', 'sig', 'hmac']) ?? '').trim()
  if (!token && !signature) return null
  if (signature && !SIGNATURE_RE.test(signature)) return null

  return {
    orderId: String(orderId),
    ticket: token,
    phone: String(phone ?? ''),
    expiresAt,
    keyId: String(firstValue(input, ['keyId', 'key_id', 'kid']) ??
      firstValue(payload, ['keyId', 'key_id', 'kid']) ??
      decoded?.payload.keyId ??
      ''),
    signature,
    legacy: token ? decoded?.legacy === true : true,
    createdAt: finiteNumber(firstValue(input, ['createdAt', 'created_at', 'issuedAt', 'issued_at']))
  }
}

function finiteNumber (value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

function parseJsonLine (line) {
  let data
  try {
    data = JSON.parse(line)
  } catch {
    return undefined
  }

  if (data == null) return null
  return normalizeRecord(data)
}

function splitLegacyFields (line) {
  if (line.includes('\t')) return line.split('\t').map(part => part.trim())
  if (line.includes('|')) return line.split('|').map(part => part.trim())
  if (line.includes(',')) return line.split(',').map(part => part.trim())
  if (line.includes(';')) return line.split(';').map(part => part.trim())

  const assignments = line.trim().split(/\s*&\s*|\s+/).filter(Boolean)
  if (assignments.some(item => item.includes('='))) {
    const object = {}
    for (const item of assignments) {
      const index = item.indexOf('=')
      if (index < 0) continue
      object[item.slice(0, index).trim()] = item.slice(index + 1).trim()
    }
    return object
  }

  return line.trim().split(/\s+/)
}

function parseLegacyLine (line) {
  const fields = splitLegacyFields(line)

  if (!Array.isArray(fields)) {
    const record = normalizeRecord(fields)
    return record
  }

  const token = fields.map(extractToken).find(Boolean) || ''
  const signature = fields.find(field =>
    field && field !== token && SIGNATURE_RE.test(field) &&
    !/^\d{9,}$/.test(field) &&
    !looksLikeDate(field)
  ) || ''

  if (token) {
    return normalizeRecord({ ticket: token, phone: findPhone(fields, token), expiresAt: findExpiry(fields, token) })
  }

  if (signature) {
    return normalizeRecord({
      orderId: findOrderId(fields, signature),
      phone: findPhone(fields, signature),
      expiresAt: findExpiry(fields, signature),
      signature
    })
  }

  return null
}

function looksLikeDate (value) {
  return /^\d{4}-\d{1,2}-\d{1,2}/.test(String(value).trim())
}

function fieldScore (field) {
  if (!field) return -1
  const text = String(field).trim()
  if (looksLikeDate(text)) return 2
  if (/^\d{10}$/.test(text) || /^\d{12,13}$/.test(text)) return 2

  const digits = text.replace(/\D/g, '')
  if (digits.length >= 7 && digits.length <= 15) return 1
  return 0
}

function findPhone (fields, excluded) {
  return fields.find(field => field !== excluded && !looksLikeDate(field) &&
    fieldScore(field) === 1) || ''
}

function findExpiry (fields, excluded) {
  return fields.find(field => field !== excluded && fieldScore(field) === 2) || null
}

function findOrderId (fields, excluded) {
  for (const field of fields) {
    if (field === excluded || fieldScore(field) === 2 || fieldScore(field) === 1) continue
    if (field) return field
  }
  return ''
}

function parseLine (line) {
  const text = String(line ?? '').replace(/\r$/, '').trim()
  if (!text) return { ok: false, reason: 'empty' }

  if (text.startsWith('{')) {
    const record = parseJsonLine(text)
    return record == null
      ? { ok: false, reason: 'bad-record' }
      : { ok: true, record }
  }

  const token = extractToken(text)
  if (token) {
    const record = normalizeRecord({
      ticket: token,
      phone: findPhone([text], token),
      expiresAt: findExpiry([text], token)
    })
    return record == null
      ? { ok: false, reason: 'bad-ticket' }
      : { ok: true, record }
  }

  const record = parseLegacyLine(text)
  return record == null
    ? { ok: false, reason: 'unsupported-legacy' }
    : { ok: true, record }
}

class TicketLedger {
  constructor (options = {}) {
    this.file = options.file || path.join(options.dir || process.cwd(), 'tickets.ndjson')
    this.now = options.now || Date.now
  }

  async readReport () {
    let raw
    try {
      raw = await fs.readFile(this.file, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return { records: [], invalid: 0, lines: 0 }
      throw error
    }

    const records = []
    let invalid = 0
    const lines = raw.split('\n')

    for (const line of lines) {
      const parsed = parseLine(line)
      if (parsed.ok) {
        records.push(parsed.record)
      } else if (parsed.reason !== 'empty') {
        invalid++
      }
    }

    return { records, invalid, lines: lines.length }
  }

  async readAll () {
    const report = await this.readReport()
    return report.records
  }

  async findByOrder (orderId) {
    const records = await this.readAll()
    let found = null
    for (const record of records) {
      if (record.orderId === String(orderId)) found = record
    }
    return found
  }

  async append (record) {
    const normalized = normalizeRecord({
      ...record,
      createdAt: record.createdAt ?? this.now()
    })
    if (normalized == null) throw new TypeError('cannot append an invalid ticket record')

    await fs.mkdir(path.dirname(this.file), { recursive: true })
    const line = `${JSON.stringify({
      v: 1,
      orderId: normalized.orderId,
      ticket: normalized.ticket,
      phone: normalized.phone,
      expiresAt: normalized.expiresAt,
      keyId: normalized.keyId,
      signature: normalized.signature,
      createdAt: normalized.createdAt
    })}\n`

    const handle = await fs.open(this.file, 'a+', 0o600)
    try {
      const stat = await handle.stat()
      if (stat.size > 0) {
        const last = Buffer.alloc(1)
        const read = await handle.read(last, 0, 1, stat.size - 1)
        if (read.bytesRead === 1 && last[0] !== 0x0a) {
          await handle.write('\n')
        }
      }
      await handle.write(line)
      await handle.sync()
    } finally {
      await handle.close()
    }

    return normalized
  }

  async compact () {
    const records = await this.readAll()
    const temp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    const body = records
      .map(record => JSON.stringify({ v: 1, ...record }))
      .join('\n')

    await fs.writeFile(temp, body ? `${body}\n` : '', { mode: 0o600 })
    await fs.rename(temp, this.file)
    return records.length
  }
}

module.exports = {
  TicketLedger,
  parseLine,
  normalizeRecord
}
