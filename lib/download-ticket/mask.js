'use strict'

function maskPhone (phone) {
  const value = String(phone ?? '').trim()
  if (!value) return ''

  const digits = value.replace(/\D/g, '')
  if (digits.length === 0) return '***'
  if (digits.length <= 4) return '*'.repeat(digits.length)

  if (digits.length >= 11) {
    return `${digits.slice(0, 3)}${'*'.repeat(digits.length - 7)}${digits.slice(-4)}`
  }

  if (digits.length >= 7) {
    return `${digits.slice(0, 2)}${'*'.repeat(digits.length - 5)}${digits.slice(-3)}`
  }

  return `${digits.slice(0, 1)}${'*'.repeat(digits.length - 2)}${digits.slice(-1)}`
}

function maskExpiry (expiresAt) {
  const timestamp = typeof expiresAt === 'number'
    ? expiresAt
    : Date.parse(String(expiresAt ?? ''))

  if (!Number.isFinite(timestamp)) return ''

  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''

  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
}

function pad (value) {
  return String(value).padStart(2, '0')
}

function presentTicket (payload, extra = {}) {
  if (payload == null) return null

  return {
    orderId: payload.orderId,
    phone: maskPhone(payload.phone),
    expiresAt: maskExpiry(payload.expiresAt),
    ...extra
  }
}

function maskSensitive (value) {
  if (Array.isArray(value)) return value.map(maskSensitive)
  if (value == null || typeof value !== 'object') return value

  const result = {}
  for (const [key, item] of Object.entries(value)) {
    if (/phone|mobile/i.test(key)) {
      result[key] = maskPhone(item)
    } else if (/expire|expiry|deadline/i.test(key)) {
      result[key] = maskExpiry(item)
    } else {
      result[key] = maskSensitive(item)
    }
  }
  return result
}

module.exports = {
  maskPhone,
  maskExpiry,
  presentTicket,
  maskSensitive
}
