'use strict'

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

function waitFor (predicate, timeoutMs = 5000, intervalMs = 20) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      try {
        if (predicate()) {
          clearInterval(timer)
          resolve()
        } else if (Date.now() - started > timeoutMs) {
          clearInterval(timer)
          reject(new Error('condition not met before timeout'))
        }
      } catch (err) {
        clearInterval(timer)
        reject(err)
      }
    }, intervalMs)
  })
}

function waitForReady (client, timeoutMs = 5000) {
  return waitFor(() => client.connected === true, timeoutMs, 20)
}

function startRedis (options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pagecache-redis-'))
  const socket = path.join(dir, 'redis.sock')
  const child = spawnRedis(dir, socket, options)
  const handle = {
    dir,
    socket,
    _child: child,
    restart () {
      this.stop()
      this._child = spawnRedis(dir, socket, options)
      return waitFor(() => fs.existsSync(socket))
    },
    stop () {
      this._child.kill('SIGTERM')
    },
    destroy () {
      this.stop()
      this._cleanup()
    }
  }
  return waitFor(() => fs.existsSync(socket)).then(() => {
    handle._prefix = `test:${path.basename(dir)}`
    handle._cleanup = () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
      // best effort temp cleanup
      }
    }
    return handle
  })
}

function spawnRedis (dir, socket, options = {}) {
  const args = [
    '--port', '0',
    '--unixsocket', socket,
    '--unixsocketperm', '700',
    '--dir', dir,
    '--dbfilename', 'dump.rdb'
  ]
  if (options.persist) {
    args.push('--save', '5 1')
  } else {
    args.push('--save', '', '--appendonly', 'no')
  }
  const child = spawn('redis-server', args, {
    stdio: ['ignore', 'ignore', 'ignore']
  })
  child.on('error', err => { throw err })
  child._dir = dir
  return child
}

module.exports = { startRedis, waitFor, waitForReady }
