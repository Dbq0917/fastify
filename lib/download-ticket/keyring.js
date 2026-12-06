'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { keyIdFor } = require('./ticket')
const { FileLease } = require('./file-lease')

const DEFAULT_GRACE_MS = 60_000

function nowValue (provider) {
  return typeof provider === 'function' ? provider() : Number(provider ?? Date.now())
}

function secretOf (entry) {
  if (typeof entry === 'string') return entry.trim()
  if (entry == null || typeof entry !== 'object') return ''
  return String(entry.secret ?? entry.key ?? entry.value ?? '').trim()
}

function normalizeKey (entry, fallbackTime) {
  const secret = secretOf(entry)
  if (!secret) return null

  const source = typeof entry === 'string' ? {} : entry
  const id = String(source.id ?? source.kid ?? keyIdFor(secret))
  const createdAt = finiteNumber(source.createdAt ?? source.created_at, fallbackTime)
  const activeFrom = finiteNumber(source.activeFrom ?? source.active_from, createdAt)
  const retiredAt = finiteNumber(source.retiredAt ?? source.retireAt ?? source.retired_at, null)

  return {
    id,
    secret,
    createdAt,
    activeFrom,
    retiredAt
  }
}

function finiteNumber (value, fallback) {
  if (value == null || value === '') return fallback
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function parseState (raw, now) {
  const text = String(raw ?? '').trim()
  if (!text) return null

  let data
  try {
    data = JSON.parse(text)
  } catch {
    if (/^[{[]/.test(text)) return null
    return parseLegacyText(text, now)
  }

  if (Array.isArray(data)) {
    const keys = data.map(item => normalizeKey(item, now)).filter(Boolean)
    return keys.length === 0 ? null : { version: 2, keys, currentId: keys[keys.length - 1].id }
  }

  if (data == null || typeof data !== 'object') return null

  const list = data.keys ?? data.keyring ?? data.entries
  let keys
  if (Array.isArray(list)) {
    keys = list.map(item => normalizeKey(item, now)).filter(Boolean)
  } else if (data.secret != null || data.key != null || data.value != null) {
    const key = normalizeKey(data, now)
    keys = key ? [key] : []
  } else if (typeof data.current === 'string' || typeof data.currentKey === 'string') {
    const secret = data.current ?? data.currentKey
    const key = normalizeKey({ secret }, now)
    keys = key ? [key] : []
  } else {
    keys = []
  }

  if (keys.length === 0) return null

  const currentId = String(data.currentId ?? data.current_id ?? data.current ?? keys[keys.length - 1].id)
  const known = keys.some(key => key.id === currentId)

  return {
    version: 2,
    keys,
    currentId: known ? currentId : keys[keys.length - 1].id
  }
}

function parseLegacyText (text, now) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (lines.length === 0) return null

  if (lines.length === 1) {
    const key = normalizeKey({ secret: lines[0] }, now)
    return key ? { version: 2, keys: [key], currentId: key.id } : null
  }

  const keys = []
  for (const line of lines) {
    const parts = line.includes('\t') ? line.split('\t') : line.split('=')
    if (parts.length === 1) {
      const key = normalizeKey({ secret: parts[0] }, now)
      if (key) keys.push(key)
      continue
    }

    const secret = parts.slice(1).join('=').trim()
    const key = normalizeKey({ id: parts[0].trim(), secret }, now)
    if (key) keys.push(key)
  }

  return keys.length === 0
    ? null
    : { version: 2, keys, currentId: keys[keys.length - 1].id }
}

class Keyring {
  constructor (options = {}) {
    this.dir = options.dir || (options.file ? path.dirname(options.file) : path.join(process.cwd(), '.download-tickets'))
    this.file = options.file || path.join(this.dir, 'keyring.json')
    this.backupFile = options.backupFile || `${this.file}.bak`
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS
    this.now = options.now || Date.now
    this.secret = options.secret
    this.keyId = options.keyId
    this.allowCreate = options.allowCreate !== false
    this.initWaitMs = options.initWaitMs ?? 5_000
    this.lease = options.lease || new FileLease({
      dir: path.join(this.dir, 'locks'),
      ttlMs: options.lockTtlMs ?? 5_000,
      now: this.now,
      owner: options.owner
    })
    this.keys = []
    this.currentId = ''
    this.loaded = false
    this.recoveredFromBackup = false
  }

  async load () {
    if (this.loaded) return this

    await fs.mkdir(this.dir, { recursive: true })

    let state = await this._readState(this.file)
    if (state == null) {
      state = await this._readState(this.backupFile)
      if (state != null) {
        this.recoveredFromBackup = true
        await this._quarantine(this.file)
        await this._writeState(state)
      }
    }

    if (state == null && this.allowCreate) {
      const result = await this.lease.withLease('keyring-init', async () => {
        const current = await this._readState(this.file)
        if (current != null) return current

        const backup = await this._readState(this.backupFile)
        if (backup != null) {
          this.recoveredFromBackup = true
          return backup
        }

        const secret = this.secret || crypto.randomBytes(32).toString('base64url')
        const key = normalizeKey({ id: this.keyId, secret }, nowValue(this.now))
        const fresh = { version: 2, keys: [key], currentId: key.id }
        await this._writeState(fresh)
        return fresh
      }, {
        waitMs: this.initWaitMs
      })

      if (!result.acquired) throw new Error(`could not initialize signing keyring in ${this.file}`)
      state = result.value
    }

    if (state == null) {
      throw new Error(`no usable signing key in ${this.file}`)
    }

    this._adopt(state)
    this.loaded = true
    return this
  }

  async currentKey (now = nowValue(this.now)) {
    await this.load()
    return this._current(now)
  }

  async verificationKeys (now = nowValue(this.now)) {
    await this.load()
    return this.keys.filter(key => {
      if (key.activeFrom != null && key.activeFrom > now) return false
      return key.retiredAt == null || key.retiredAt >= now
    })
  }

  async rotate (options = {}) {
    await this.load()

    const result = await this.lease.withLease('keyring', async () => {
      const disk = await this._readState(this.file)
      if (disk != null) this._adopt(disk)
      return this._rotateUnlocked(options)
    }, {
      waitMs: options.waitMs ?? 5_000,
      ttlMs: options.lockTtlMs
    })
    return result.acquired ? result.value : null
  }

  async addKey (secret, options = {}) {
    await this.load()
    if (!secret) throw new TypeError('addKey requires a secret')

    const result = await this.lease.withLease('keyring', async () => {
      const disk = await this._readState(this.file)
      if (disk != null) this._adopt(disk)

      const now = options.now == null ? nowValue(this.now) : Number(options.now)
      const key = normalizeKey({
        id: options.id,
        secret,
        createdAt: now,
        activeFrom: options.activeFrom == null ? now : options.activeFrom,
        retiredAt: options.retiredAt
      }, now)

      const existing = this.keys.find(item => item.id === key.id)
      if (existing == null) {
        this.keys.push(key)
      }

      const state = this._state()
      await this._writeState(state)
      return key
    }, { waitMs: options.waitMs ?? 5_000 })
    return result.acquired ? result.value : null
  }

  async _rotateUnlocked (options) {
    const now = options.now == null ? nowValue(this.now) : Number(options.now)
    const graceMs = options.graceMs ?? this.graceMs
    const secret = options.secret || crypto.randomBytes(32).toString('base64url')
    const id = String(options.id ?? keyIdFor(secret))

    if (this.keys.some(key => key.id === id && key.secret === secret)) {
      const existing = this.keys.find(key => key.id === id)
      this.currentId = existing.id
      return existing
    }

    const previous = this.keys.find(key => key.id === this.currentId)
    if (previous != null && previous.retiredAt == null) {
      previous.retiredAt = now + graceMs
    }

    const key = normalizeKey({
      id,
      secret,
      createdAt: now,
      activeFrom: now,
      retiredAt: null
    }, now)

    this.keys.push(key)
    this.currentId = key.id

    const cutoff = now - Math.max(graceMs * 2, 24 * 60 * 60 * 1000)
    this.keys = this.keys.filter(item => item.retiredAt == null || item.retiredAt >= cutoff)
    const current = this.keys.find(item => item.id === this.currentId)
    if (current == null) this.keys.push(key)

    await this._writeState(this._state())
    return key
  }

  _current (now) {
    let current = this.keys.find(key => key.id === this.currentId)
    if (current != null && (current.activeFrom == null || current.activeFrom <= now)) {
      return current
    }
    current = this.keys.find(key => key.retiredAt == null || key.retiredAt >= now) || current
    return current || null
  }

  _state () {
    return {
      version: 2,
      currentId: this.currentId,
      keys: this.keys.slice()
    }
  }

  _adopt (state) {
    this.keys = state.keys.map(key => ({ ...key }))
    this.currentId = state.currentId
  }

  async _readState (file) {
    try {
      const raw = await fs.readFile(file, 'utf8')
      return parseState(raw, nowValue(this.now))
    } catch {
      return null
    }
  }

  async _writeState (state) {
    await fs.mkdir(this.dir, { recursive: true })

    const temp = `${this.file}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`
    const body = JSON.stringify(state)
    let handle
    try {
      handle = await fs.open(temp, 'wx', 0o600)
      await handle.writeFile(body, 'utf8')
      await handle.sync()
      await handle.close()

      await this._backupCurrent()
      await fs.rename(temp, this.file)
    } catch (error) {
      if (handle) await handle.close().catch(() => {})
      await fs.unlink(temp).catch(() => {})
      throw error
    }
  }

  async _backupCurrent () {
    let raw
    try {
      raw = await fs.readFile(this.file, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }

    if (parseState(raw, nowValue(this.now)) == null) {
      await this._quarantine(this.file)
      return
    }

    await fs.rm(this.backupFile, { force: true })
    await fs.rename(this.file, this.backupFile)
  }

  async _quarantine (file) {
    try {
      await fs.rename(file, `${file}.corrupt.${Date.now()}.${process.pid}`)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
}

module.exports = {
  Keyring,
  parseState
}
