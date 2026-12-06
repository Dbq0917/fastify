'use strict'

const crypto = require('node:crypto')
const codec = require('./codec')

const RELEASE_LOCK_SCRIPT = 'if redis.call("get",KEYS[1])==ARGV[1] then return redis.call("del",KEYS[1]) else return 0 end'

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

class PageCache {
  constructor (options) {
    if (!options || !options.redis) {
      throw new TypeError('PageCache requires a redis client')
    }
    this.redis = options.redis
    this.prefix = options.prefix ?? 'pagecache'
    this.ttlMs = options.ttlMs ?? 0
    this.lockTtlMs = options.lockTtlMs ?? 30000
    this.maxEntriesPerWrite = options.maxEntriesPerWrite ?? 100
    this.maxWriteDelayMs = options.maxWriteDelayMs ?? 200
    this.maxLockWaitMs = options.maxLockWaitMs ?? this.lockTtlMs
    this.pollIntervalMs = options.pollIntervalMs ?? 25

    this._inflight = new Map()
    this._writeBuffer = new Map()
    this._flushTimer = null
    this._flushing = false
    this._closed = false

    this.stats = {
      hits: 0,
      misses: 0,
      coalesced: 0,
      evicted: 0,
      flushes: 0,
      invalidations: 0,
      corrupt: 0
    }
  }

  _dataKey (url) {
    const hash = crypto.createHash('sha1').update(url, 'utf8').digest('hex')
    return `${this.prefix}:page:${hash}`
  }

  _lockKey (url) {
    return `${this._dataKey(url)}:lock`
  }

  getOrLoad (url, loader) {
    const local = this._inflight.get(url)
    if (local) {
      this.stats.coalesced += 1
      return local.promise
    }
    const inflight = { promise: null }
    inflight.promise = this._getOrLoad(url, loader)
    this._inflight.set(url, inflight)
    inflight.promise.finally(() => this._inflight.delete(url)).catch(() => {})
    return inflight.promise
  }

  async _getOrLoad (url, loader) {
    const cached = await this._read(url)
    if (cached.found) return cached.value

    const token = crypto.randomBytes(16).toString('hex')
    const locked = await this._acquireLock(url, token)
    if (locked) {
      return this._loadUncached(url, loader, token)
    }
    return this._waitForPeer(url, loader)
  }

  async _read (url) {
    const key = this._dataKey(url)
    let document
    try {
      document = await this.redis.command(['GET', key])
    } catch {
      // cache tier outage must never break the product API: fall through and load
      return { found: false }
    }
    if (document === null) {
      this.stats.misses += 1
      return { found: false }
    }
    try {
      const decoded = codec.decode(document)
      this.stats.hits += 1
      return { found: true, value: decoded.value }
    } catch (err) {
      if (err instanceof codec.CorruptDocumentError || err instanceof codec.UnsupportedVersionError) {
        this.stats.corrupt += 1
        try {
          await this.redis.command(['DEL', key])
          this.stats.evicted += 1
        } catch {
          // best effort cleanup; next request recomputes
        }
        this.stats.misses += 1
        return { found: false }
      }
      throw err
    }
  }

  async _acquireLock (url, token) {
    try {
      const reply = await this.redis.command(
        ['SET', this._lockKey(url), token, 'PX', String(this.lockTtlMs), 'NX']
      )
      return reply !== null
    } catch {
      // if the lock tier is unavailable, compute once locally instead of queuing forever
      return true
    }
  }

  async _releaseLock (url, token) {
    try {
      await this.redis.command(['EVAL', RELEASE_LOCK_SCRIPT, '1', this._lockKey(url), token])
    } catch {
      // lock TTL reclaims it eventually
    }
  }

  async _loadUncached (url, loader, token) {
    try {
      const value = await loader()
      const cacheable = value === undefined ? null : value
      await this.set(url, cacheable).catch(() => {
        // a failed cache write must not fail the request; the next load recomputes
      })
      return value
    } finally {
      await this._releaseLock(url, token)
    }
  }

  async _waitForPeer (url, loader) {
    const deadline = Date.now() + this.maxLockWaitMs
    while (Date.now() < deadline) {
      await sleep(this.pollIntervalMs)
      const cached = await this._read(url)
      if (cached.found) return cached.value

      let lockExists
      try {
        lockExists = await this.redis.command(['EXISTS', this._lockKey(url)])
      } catch {
        lockExists = 1
      }
      if (lockExists === 0) {
        // peer died or released without writing; re-read once, then compute locally
        const recheck = await this._read(url)
        if (recheck.found) return recheck.value
        const token = crypto.randomBytes(16).toString('hex')
        const locked = await this._acquireLock(url, token)
        if (locked) return this._loadUncached(url, loader, token)
      }
    }
    // lock wait budget exhausted: protect availability, compute once locally
    return loader()
  }

  set (url, value) {
    if (this._closed) return Promise.resolve()
    const key = this._dataKey(url)
    const existing = this._writeBuffer.get(key)
    if (existing) {
      existing.value = codec.encode(value)
      const existingPromise = new Promise((resolve, reject) => existing.waiters.push({ resolve, reject }))
      existingPromise.catch(() => {})
      return existingPromise
    }

    const entry = {
      value: codec.encode(value),
      waiters: []
    }
    const promise = new Promise((resolve, reject) => entry.waiters.push({ resolve, reject }))
    promise.catch(() => {})
    this._writeBuffer.set(key, entry)

    if (this._writeBuffer.size >= this.maxEntriesPerWrite) {
      this._scheduleFlush(0)
    } else {
      this._scheduleFlush(this.maxWriteDelayMs)
    }
    return promise
  }

  _scheduleFlush (delayMs) {
    if (this._flushing) return
    if (this._flushTimer && delayMs === 0) {
      clearTimeout(this._flushTimer)
      this._flushTimer = null
    }
    if (this._flushTimer) return
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null
      this.flush().catch(() => {})
    }, delayMs)
    if (typeof this._flushTimer.unref === 'function') this._flushTimer.unref()
  }

  async flush () {
    if (this._flushing || this._writeBuffer.size === 0) return
    this._flushing = true
    if (this._flushTimer) {
      clearTimeout(this._flushTimer)
      this._flushTimer = null
    }
    const batch = this._writeBuffer
    this._writeBuffer = new Map()

    const keys = [...batch.keys()]
    const commands = keys.map(key => {
      const args = ['SET', key, batch.get(key).value]
      if (this.ttlMs > 0) {
        args.push('PX', String(this.ttlMs))
      }
      return args
    })

    let replies
    try {
      replies = await this.redis.pipeline(commands)
      const failure = replies.find(reply => reply instanceof Error)
      for (const key of keys) {
        const entry = batch.get(key)
        for (const waiter of entry.waiters) {
          if (failure) waiter.reject(failure)
          else waiter.resolve()
        }
      }
      this.stats.flushes += 1
    } catch (err) {
      if (this._closed) {
        for (const key of keys) {
          for (const waiter of batch.get(key).waiters) waiter.resolve()
        }
        this._flushing = false
        return
      }
      for (const key of keys) {
        for (const waiter of batch.get(key).waiters) waiter.reject(err)
      }
    } finally {
      this._flushing = false
      if (this._closed === false && this._writeBuffer.size > 0) {
        this._scheduleFlush(this.maxWriteDelayMs)
      }
    }
  }

  async invalidate (url) {
    const key = this._dataKey(url)
    // drop a pending write first so a buffered old page cannot overwrite the fresh state
    const pending = this._writeBuffer.get(key)
    if (pending) {
      this._writeBuffer.delete(key)
      for (const waiter of pending.waiters) waiter.resolve()
    }
    if (this._flushTimer && this._writeBuffer.size === 0 && this._flushing === false) {
      clearTimeout(this._flushTimer)
      this._flushTimer = null
    }
    const removed = await this.redis.command(['DEL', key])
    this.stats.invalidations += 1
    return removed
  }

  async close () {
    this._closed = true
    if (this._flushTimer) {
      clearTimeout(this._flushTimer)
      this._flushTimer = null
    }
    await this.flush()
    await this.redis.quit()
  }
}

module.exports = { PageCache }
