'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

const DEFAULT_TTL_MS = 30_000

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function leaseName (name) {
  return crypto.createHash('sha256').update(String(name)).digest('hex').slice(0, 32)
}

class FileLease {
  constructor (options = {}) {
    this.dir = options.dir
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.pollMs = options.pollMs ?? 25
    this.now = options.now || Date.now
    this.owner = options.owner ||
      `${os.hostname()}:${process.pid}:${crypto.randomBytes(6).toString('base64url')}`
  }

  fileFor (name) {
    if (!this.dir) throw new TypeError('file lease requires a directory')
    return path.join(this.dir, `${leaseName(name)}.lock`)
  }

  async acquire (name, options = {}) {
    await fs.mkdir(this.dir, { recursive: true })

    const file = this.fileFor(name)
    const ttlMs = options.ttlMs ?? this.ttlMs
    const waitMs = options.waitMs ?? 0
    const deadline = this.now() + waitMs

    for (;;) {
      try {
        const handle = await this._create(file, ttlMs)
        return { acquired: true, ...handle }
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }

      const stale = await this._isStale(file, ttlMs)
      if (stale) {
        await this._takeover(file)
        continue
      }

      const remaining = deadline - this.now()
      if (waitMs <= 0 || remaining <= 0) {
        return { acquired: false, owner: this.owner, file }
      }
      await sleep(Math.min(this.pollMs, remaining))
    }
  }

  async withLease (name, task, options = {}) {
    const handle = await this.acquire(name, options)
    if (!handle.acquired) return { acquired: false, value: undefined }

    try {
      const value = await task(handle)
      return { acquired: true, value }
    } finally {
      await this.release(handle)
    }
  }

  async release (handle) {
    if (!handle || !handle.acquired || !handle.file) return false

    try {
      const current = await this._read(handle.file)
      if (current == null || current.token !== handle.token || current.owner !== handle.owner) {
        return false
      }
      await fs.unlink(handle.file)
      return true
    } catch (error) {
      if (error.code === 'ENOENT') return true
      return false
    }
  }

  async extend (handle, ttlMs = this.ttlMs) {
    if (!handle || !handle.file || !handle.token) return false

    try {
      const current = await this._read(handle.file)
      if (current == null || current.token !== handle.token) return false
      current.expiresAt = this.now() + ttlMs
      await this._replace(handle.file, current)
      return true
    } catch {
      return false
    }
  }

  async _create (file, ttlMs) {
    const token = crypto.randomBytes(12).toString('base64url')
    const now = this.now()
    const body = {
      owner: this.owner,
      token,
      pid: process.pid,
      host: os.hostname(),
      createdAt: now,
      expiresAt: now + ttlMs
    }

    let fileHandle
    try {
      fileHandle = await fs.open(file, 'wx', 0o600)
      await fileHandle.writeFile(JSON.stringify(body), 'utf8')
      await fileHandle.sync()
    } catch (error) {
      if (fileHandle) await fileHandle.close().catch(() => {})
      throw error
    }

    await fileHandle.close()
    return { file, token, owner: this.owner, expiresAt: body.expiresAt }
  }

  async _replace (file, body) {
    const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    await fs.writeFile(temp, JSON.stringify(body), { mode: 0o600 })
    await fs.rename(temp, file)
  }

  async _read (file) {
    try {
      const raw = await fs.readFile(file, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed == null || typeof parsed !== 'object') return null
      return parsed
    } catch {
      return null
    }
  }

  async _isStale (file, ttlMs) {
    const parsed = await this._read(file)
    if (parsed != null && Number.isFinite(Number(parsed.expiresAt))) {
      return Number(parsed.expiresAt) <= this.now()
    }

    try {
      const stat = await fs.stat(file)
      return stat.mtimeMs + ttlMs <= this.now()
    } catch (error) {
      return error.code === 'ENOENT'
    }
  }

  async _takeover (file) {
    const retired = `${file}.stale.${process.pid}.${crypto.randomBytes(5).toString('hex')}`
    try {
      await fs.rename(file, retired)
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    await fs.unlink(retired).catch(() => {})
  }
}

module.exports = {
  FileLease
}
