'use strict'

const crypto = require('node:crypto')

const MAGIC = 'PC1'
const CURRENT_VERSION = 2

class CorruptDocumentError extends Error {
  constructor (message) {
    super(message)
    this.name = 'CorruptDocumentError'
  }
}

class UnsupportedVersionError extends Error {
  constructor (message) {
    super(message)
    this.name = 'UnsupportedVersionError'
  }
}

function encode (value, options = {}) {
  const version = options.version ?? CURRENT_VERSION
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  const checksum = crypto.createHash('sha256').update(body).digest('hex')
  if (version === 1) {
    return Buffer.concat([
      Buffer.from(`${MAGIC}|1|${checksum}\n`, 'utf8'),
      body
    ])
  }
  const metadata = Buffer.from(JSON.stringify({ checksum, writtenAt: Date.now() }), 'utf8')
  return Buffer.concat([
    Buffer.from(`${MAGIC}|2\n`, 'utf8'),
    Buffer.from(`${metadata.length}\n`, 'utf8'),
    metadata,
    Buffer.from('\n', 'utf8'),
    body
  ])
}

function readLine (buffer, start) {
  const end = buffer.indexOf('\n', start)
  if (end === -1) {
    throw new CorruptDocumentError('truncated document header')
  }
  return { line: buffer.toString('utf8', start, end).replace(/\r$/, ''), next: end + 1 }
}

function parseJson (body, label) {
  try {
    return JSON.parse(body.toString('utf8'))
  } catch (err) {
    throw new CorruptDocumentError(`${label} is not valid JSON: ${err.message}`)
  }
}

function decode (document) {
  if (Buffer.isBuffer(document) === false) {
    throw new CorruptDocumentError('document must be a Buffer')
  }

  // legacy: early versions stored one plain JSON document per file with no header
  if (document.subarray(0, MAGIC.length).toString('utf8') !== MAGIC) {
    return { version: 0, value: parseJson(document, 'legacy document') }
  }

  const header = readLine(document, 0)
  const parts = header.line.split('|')
  const version = Number(parts[1])

  if (version === 1) {
    const expectedChecksum = parts[2]
    const body = document.subarray(header.next)
    const actualChecksum = crypto.createHash('sha256').update(body).digest('hex')
    if (!expectedChecksum || actualChecksum !== expectedChecksum) {
      throw new CorruptDocumentError('v1 checksum mismatch')
    }
    return { version: 1, value: parseJson(body, 'v1 document') }
  }

  if (version === 2) {
    const lengthLine = readLine(document, header.next)
    const metaLength = Number(lengthLine.line)
    if (!Number.isInteger(metaLength) || metaLength <= 0) {
      throw new CorruptDocumentError('v2 metadata length is invalid')
    }
    const metaStart = lengthLine.next
    const metaEnd = metaStart + metaLength
    if (document.length < metaEnd + 1) {
      throw new CorruptDocumentError('v2 document is truncated')
    }
    const metadata = parseJson(document.subarray(metaStart, metaEnd), 'v2 metadata')
    const body = document.subarray(metaEnd + 1)
    const actualChecksum = crypto.createHash('sha256').update(body).digest('hex')
    if (actualChecksum !== metadata.checksum) {
      throw new CorruptDocumentError('v2 checksum mismatch')
    }
    return { version: 2, value: parseJson(body, 'v2 document') }
  }

  throw new UnsupportedVersionError(`cache document version ${version} cannot be read`)
}

module.exports = {
  MAGIC,
  CURRENT_VERSION,
  CorruptDocumentError,
  UnsupportedVersionError,
  encode,
  decode
}
