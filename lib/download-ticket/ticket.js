'use strict'

const crypto = require('node:crypto')

const TICKET_VERSION = 1
const MAX_TICKET_LENGTH = 4096

function keyIdFor (secret) {
  return `kid_${crypto.createHash('sha256').update(String(secret)).digest('hex').slice(0, 16)}`
}

function normalizeExpiry (expiresAt) {
  if (expiresAt instanceof Date) return expiresAt.getTime()
  if (typeof expiresAt === 'number') return expiresAt
  if (typeof expiresAt === 'bigint') return Number(expiresAt)

  const text = String(expiresAt ?? '').trim()
  if (/^-?\d+$/.test(text)) return Number(text)

  const parsed = Date.parse(text)
  return parsed
}

function normalizePayload (input) {
  const expiresAt = normalizeExpiry(input.expiresAt ?? input.expires_at ?? input.expiry ?? input.deadline)

  if (!input || input.orderId == null || String(input.orderId).trim() === '') {
    throw new TypeError('ticket payload requires orderId')
  }
  if (!Number.isFinite(expiresAt)) {
    throw new TypeError('ticket payload requires a valid expiresAt')
  }

  return {
    v: TICKET_VERSION,
    orderId: String(input.orderId),
    phone: input.phone == null ? '' : String(input.phone),
    expiresAt: Math.trunc(expiresAt),
    keyId: input.keyId == null ? '' : String(input.keyId)
  }
}

function canonicalText (payload) {
  return JSON.stringify([
    payload.v,
    payload.orderId,
    payload.phone,
    payload.expiresAt,
    payload.keyId
  ])
}

function legacyTexts (payload) {
  const newline = [
    payload.v,
    payload.orderId,
    payload.phone,
    payload.expiresAt,
    payload.keyId
  ].join('\n')

  return [
    canonicalText(payload),
    newline,
    JSON.stringify({
      v: payload.v,
      orderId: payload.orderId,
      phone: payload.phone,
      expiresAt: payload.expiresAt,
      keyId: payload.keyId
    }),
    `${payload.orderId}|${payload.phone}|${payload.expiresAt}`,
    `${payload.orderId}|${payload.expiresAt}|${payload.phone}`,
    [payload.orderId, payload.phone, payload.expiresAt].join('\n'),
    `${payload.orderId}:${payload.phone}:${payload.expiresAt}`,
    `${payload.orderId}:${payload.expiresAt}`
  ]
}

function hmac (secret, text) {
  return crypto.createHmac('sha256', secret).update(text).digest()
}

function createTicket (input, key) {
  if (!key || !key.secret) throw new TypeError('ticket signing requires a key')

  const payload = normalizePayload({
    ...input,
    keyId: input.keyId || key.id || keyIdFor(key.secret)
  })
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = hmac(key.secret, canonicalText(payload)).toString('base64url')

  return `v${TICKET_VERSION}.${body}.${signature}`
}

function decodeTicket (token) {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TICKET_LENGTH) {
    return null
  }

  const value = token.trim()
  const parts = value.split('.')

  if (parts.length === 3 && (parts[0] === 'v1' || parts[0] === '1')) {
    return decodeParts(parts[1], parts[2])
  }

  if (parts.length === 2) {
    return decodeParts(parts[0], parts[1])
  }

  if (parts.length === 3) {
    const direct = decodeParts(parts[0], parts[2])
    if (direct) return direct
    return legacyFields(parts[0], '', parts[1], parts[2])
  }

  if (parts.length === 4) {
    const candidate = decodeParts(parts[0], parts[3])
    if (candidate) return candidate
    return legacyFields(parts[0], parts[1], parts[2], parts[3])
  }

  return null
}

function decodeParts (bodyPart, signature) {
  try {
    const raw = Buffer.from(bodyPart, 'base64url').toString('utf8')
    const parsed = JSON.parse(raw)
    const payload = normalizePayload({
      ...parsed,
      keyId: parsed.keyId ?? parsed.kid ?? ''
    })
    return { payload, signature }
  } catch {
    return null
  }
}

function legacyFields (first, second, third, signature) {
  if (!first || !signature || !looksLikeSignature(signature)) return null

  if (/^-?\d+$/.test(third) && Number.isFinite(normalizeExpiry(third))) {
    return {
      payload: normalizePayload({
        orderId: first,
        phone: looksLikePhone(second) ? second : '',
        expiresAt: third,
        keyId: ''
      }),
      signature
    }
  }

  if (/^-?\d+$/.test(second) && Number.isFinite(normalizeExpiry(second))) {
    return {
      payload: normalizePayload({
        orderId: first,
        phone: '',
        expiresAt: second,
        keyId: ''
      }),
      signature
    }
  }

  return null
}

function looksLikeSignature (value) {
  return /^[A-Za-z0-9_+/=-]{16,}$/.test(String(value))
}

function looksLikePhone (value) {
  const digits = String(value).replace(/\D/g, '')
  return digits.length >= 7 && digits.length <= 15
}

function signatureBuffers (signature) {
  const text = String(signature ?? '').trim()
  if (!text) return []

  const buffers = []
  if (/^[0-9a-f]{64}$/i.test(text)) {
    buffers.push(Buffer.from(text, 'hex'))
  }

  try {
    const bytes = Buffer.from(text, 'base64url')
    if (bytes.length > 0) buffers.push(bytes)
  } catch {}

  try {
    const bytes = Buffer.from(text, 'base64')
    if (bytes.length > 0) buffers.push(bytes)
  } catch {}

  return buffers
}

function signatureMatches (payload, secret, signature) {
  const actual = signatureBuffers(signature)
  if (actual.length === 0) return false

  const candidates = legacyTexts(payload)
  for (const text of candidates) {
    const expected = hmac(secret, text)
    for (const received of actual) {
      if (received.length === expected.length && crypto.timingSafeEqual(received, expected)) {
        return true
      }
    }
  }

  return false
}

function verifyTicket (token, keys, options = {}) {
  const decoded = decodeTicket(token)
  if (decoded == null) {
    return { ok: false, reason: 'malformed' }
  }

  const now = options.now == null ? Date.now() : Number(options.now)
  const payload = decoded.payload
  const candidates = Array.isArray(keys) ? keys : [keys]
  const usableKeys = candidates
    .filter(key => key != null && key.secret)
    .map(key => ({ ...key, id: key.id || keyIdFor(key.secret) }))

  let signer = null
  if (payload.keyId) {
    signer = usableKeys.find(key => key.id === payload.keyId) || null
  }

  const ordered = signer
    ? [signer, ...usableKeys.filter(key => key !== signer)]
    : usableKeys

  let matchedKey = null
  for (const key of ordered) {
    if (signatureMatches(payload, key.secret, decoded.signature)) {
      matchedKey = key
      break
    }
  }

  if (matchedKey == null) {
    return {
      ok: false,
      reason: usableKeys.length === 0 ? 'unknown-key' : 'bad-signature',
      payload,
      keyId: payload.keyId
    }
  }

  if (!options.allowExpired && now > payload.expiresAt) {
    return {
      ok: false,
      reason: 'expired',
      payload,
      keyId: matchedKey.id
    }
  }

  return {
    ok: true,
    payload,
    keyId: matchedKey.id,
    legacy: decoded.legacy === true
  }
}

function verifyLegacyRecord (record, keys, options = {}) {
  if (record == null) return { ok: false, reason: 'malformed' }
  if (record.ticket) return verifyTicket(record.ticket, keys, options)
  if (!record.signature) return { ok: false, reason: 'malformed', payload: record }

  let payload
  try {
    payload = normalizePayload({
      orderId: record.orderId,
      phone: record.phone,
      expiresAt: record.expiresAt,
      keyId: record.keyId
    })
  } catch {
    return { ok: false, reason: 'malformed', payload: record }
  }

  const now = options.now == null ? Date.now() : Number(options.now)
  const usableKeys = (Array.isArray(keys) ? keys : [keys])
    .filter(key => key != null && key.secret)
    .map(key => ({ ...key, id: key.id || keyIdFor(key.secret) }))

  for (const key of usableKeys) {
    if (signatureMatches(payload, key.secret, record.signature)) {
      if (!options.allowExpired && now > payload.expiresAt) {
        return { ok: false, reason: 'expired', payload, keyId: key.id }
      }
      return { ok: true, payload, keyId: key.id, legacy: true }
    }
  }

  return {
    ok: false,
    reason: usableKeys.length === 0 ? 'unknown-key' : 'bad-signature',
    payload
  }
}

module.exports = {
  TICKET_VERSION,
  keyIdFor,
  normalizeExpiry,
  normalizePayload,
  canonicalText,
  createTicket,
  decodeTicket,
  verifyTicket,
  verifyLegacyRecord,
  signatureMatches
}
