'use strict'

const net = require('node:net')

class ReplyError extends Error {
  constructor (message) {
    super(message)
    this.name = 'ReplyError'
  }
}

class NotConnectedError extends Error {
  constructor (message) {
    super(message)
    this.name = 'NotConnectedError'
  }
}

class ConnectionTimeoutError extends Error {
  constructor (message) {
    super(message)
    this.name = 'ConnectionTimeoutError'
  }
}

class CommandTimeoutError extends Error {
  constructor (message) {
    super(message)
    this.name = 'CommandTimeoutError'
  }
}

function encodeCommand (args) {
  const chunks = [Buffer.from(`*${args.length}\r\n`, 'ascii')]
  for (const arg of args) {
    const bytes = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg), 'utf8')
    chunks.push(Buffer.from(`$${bytes.length}\r\n`, 'ascii'))
    chunks.push(bytes)
    chunks.push(Buffer.from('\r\n', 'ascii'))
  }
  return Buffer.concat(chunks)
}

function parseReply (buffer, offset) {
  const type = buffer[offset]
  const lineEnd = buffer.indexOf('\r\n', offset + 1)
  if (lineEnd === -1) return null
  const line = buffer.toString('utf8', offset + 1, lineEnd)
  const next = lineEnd + 2

  if (type === 43) { // + simple string
    return { value: line, offset: next }
  }
  if (type === 45) { // - error
    return { value: new ReplyError(line), offset: next }
  }
  if (type === 58) { // : integer
    return { value: Number(line), offset: next }
  }
  if (type === 36) { // $ bulk string
    const length = Number(line)
    if (length === -1) return { value: null, offset: next }
    if (buffer.length < next + length + 2) return null
    const value = buffer.subarray(next, next + length)
    return { value, offset: next + length + 2 }
  }
  if (type === 42) { // * array
    const count = Number(line)
    if (count === -1) return { value: null, offset: next }
    let cursor = next
    const items = new Array(count)
    for (let index = 0; index < count; index++) {
      const parsed = parseReply(buffer, cursor)
      if (parsed === null) return null
      items[index] = parsed.value
      cursor = parsed.offset
    }
    return { value: items, offset: cursor }
  }
  throw new ReplyError(`unsupported RESP type byte: ${type}`)
}

function delay (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

class RedisClient {
  constructor (options = {}) {
    this.host = options.host ?? '127.0.0.1'
    this.port = options.port ?? 6379
    this.path = options.path ?? null
    this.password = options.password ?? null
    this.db = options.db ?? 0
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5000
    this.commandTimeoutMs = options.commandTimeoutMs ?? 0
    this.reconnectDelayMs = options.reconnectDelayMs ?? 100
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 100

    this._socket = null
    this._queue = []
    this._buffer = Buffer.alloc(0)
    this._state = 'idle'
    this._closing = false
    this._reconnectAttempts = 0
  }

  get connected () {
    return this._state === 'ready'
  }

  async connect () {
    if (this._state === 'ready') return
    this._closing = false
    try {
      await this._open()
      if (this.password) {
        await this._request(encodeCommand(['AUTH', this.password]))
      }
      if (this.db) {
        await this._request(encodeCommand(['SELECT', String(this.db)]))
      }
    } catch (err) {
      this.close()
      throw err
    }
    this._state = 'ready'
  }

  async _open () {
    if (this._state === 'idle' || this._state === 'closed') {
      this._state = 'connecting'
    }
    const socket = this.path
      ? net.createConnection({ path: this.path })
      : net.createConnection({ host: this.host, port: this.port })
    socket.setNoDelay(true)
    socket.on('data', chunk => this._onData(chunk))
    socket.on('error', err => this._onSocketError(err))
    socket.on('close', () => this._onClose())
    this._socket = socket

    let timer
    let settled = false
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        socket.destroy()
        settled = true
        reject(new ConnectionTimeoutError('redis connect timeout'))
      }, this.connectTimeoutMs)
    })
    try {
      await Promise.race([
        new Promise((resolve, reject) => {
          socket.once('connect', resolve)
          socket.once('close', () => {
            if (settled === false) {
              settled = true
              reject(new NotConnectedError('socket closed during connect'))
            }
          })
        }),
        timeout
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  _request (bytes, returnErrors = false) {
    return new Promise((resolve, reject) => {
      if (this._state !== 'ready' || this._socket === null) {
        reject(new NotConnectedError('redis client is not connected'))
        return
      }
      const item = { resolve, reject, returnErrors, timer: null }
      if (this.commandTimeoutMs > 0) {
        item.timer = setTimeout(() => {
          const position = this._queue.indexOf(item)
          if (position !== -1) this._queue.splice(position, 1)
          reject(new CommandTimeoutError('redis command timeout'))
        }, this.commandTimeoutMs)
      }
      this._queue.push(item)
      this._socket.write(bytes)
    })
  }

  command (args) {
    return this._request(encodeCommand(args))
  }

  pipeline (commands) {
    return new Promise((resolve, reject) => {
      if (this._state !== 'ready' || this._socket === null) {
        reject(new NotConnectedError('redis client is not connected'))
        return
      }
      if (commands.length === 0) {
        resolve([])
        return
      }

      const bytes = Buffer.concat(commands.map(encodeCommand))
      const results = new Array(commands.length)
      let remaining = commands.length
      commands.forEach((_, index) => {
        this._queue.push({
          returnErrors: true,
          timer: null,
          resolve: value => {
            results[index] = value
            remaining -= 1
            if (remaining === 0) resolve(results)
          },
          reject
        })
      })
      this._socket.write(bytes)
    })
  }

  _onData (chunk) {
    this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk])
    let offset = 0
    while (this._queue.length > 0) {
      const parsed = parseReply(this._buffer, offset)
      if (parsed === null) break
      offset = parsed.offset
      const item = this._queue.shift()
      if (item.timer) clearTimeout(item.timer)
      if (parsed.value instanceof ReplyError && item.returnErrors === false) {
        item.reject(parsed.value)
      } else {
        item.resolve(parsed.value)
      }
    }
    this._buffer = offset === 0 ? this._buffer : this._buffer.subarray(offset)
  }

  _onSocketError (err) {
    this._lastError = err
  }

  _onClose () {
    this._socket = null
    this._buffer = Buffer.alloc(0)
    if (this._state === 'reconnecting') {
      // the active reconnect loop owns this failed socket; just release its queue
      const error = this._lastError ?? new NotConnectedError('redis connection closed')
      this._lastError = null
      for (const item of this._queue.splice(0)) {
        if (item.timer) clearTimeout(item.timer)
        item.reject(error)
      }
      return
    }
    this._state = 'closed'
    const error = this._lastError ?? new NotConnectedError('redis connection closed')
    this._lastError = null
    for (const item of this._queue.splice(0)) {
      if (item.timer) clearTimeout(item.timer)
      item.reject(error)
    }
    this._reconnect().catch(() => {})
  }

  async _reconnect () {
    if (this._closing || this._state === 'reconnecting' || this._state === 'ready') return
    this._state = 'reconnecting'
    while (this._closing === false && this._reconnectAttempts < this.maxReconnectAttempts) {
      this._reconnectAttempts += 1
      try {
        await this._open()
        if (this.password) await this._requestWhileConnecting(['AUTH', this.password])
        if (this.db) await this._requestWhileConnecting(['SELECT', String(this.db)])
        this._reconnectAttempts = 0
        this._state = 'ready'
        return
      } catch {
        await delay(this.reconnectDelayMs * Math.min(this._reconnectAttempts, 10))
      }
    }
    this._state = 'closed'
    this._closing = true
  }

  _requestWhileConnecting (args) {
    return new Promise((resolve, reject) => {
      const item = { resolve, reject, returnErrors: false, timer: null }
      this._queue.push(item)
      this._socket.write(encodeCommand(args))
    })
  }

  async quit () {
    this._closing = true
    if (this._state === 'ready' && this._socket !== null) {
      try {
        await this.command(['QUIT'])
      } catch {
        // server may close the socket before replying
      }
    }
    this._destroy()
    this._state = 'closed'
  }

  close () {
    this._closing = true
    this._destroy()
    this._state = 'closed'
  }

  _destroy () {
    if (this._socket) {
      this._socket.removeAllListeners('close')
      this._socket.destroy()
      this._socket = null
    }
  }
}

module.exports = {
  RedisClient,
  ReplyError,
  NotConnectedError,
  ConnectionTimeoutError,
  CommandTimeoutError,
  encodeCommand
}
