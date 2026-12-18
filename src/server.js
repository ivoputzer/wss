import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { PREFRAMED, preframeMessage } from './frame.js'
import { performHandshake } from './handshake.js'
import { WebSocketConnection } from './connection.js'

export function defaultHttpHandler (req, res) {
  res.writeHead(426, {
    'content-type': 'text/plain',
    'content-length': '16',
    'sec-websocket-version': '13'
  })
  res.end(req.method === 'HEAD' ? undefined : 'Upgrade Required')
}

export class WebSocketServer extends EventEmitter {
  #server = null
  #ownsServer = false
  #noServer = false
  #options
  #backlog
  #clients = new Set()
  #closed = false
  #onUpgrade = null
  #onServerError = null
  #onListening = null
  #onServerClose = null

  constructor (options = {}, connectionListener) {
    super()
    if (typeof options === 'function') {
      connectionListener = options
      options = {}
    }
    if (options === null || typeof options !== 'object') {
      throw new TypeError('Options must be an object')
    }
    if (options.server && options.noServer) {
      throw new TypeError('Cannot specify both server and noServer')
    }

    const {
      server = null,
      noServer = false,
      path = null,
      maxPayload = 10485760,
      subprotocols = null,
      verifyOrigin = null,
      zeroCopyBinary = false,
      closeTimeoutMs = 5000,
      timers,
      backlog = 511,
      closeServer = true,
      key,
      cert,
      pfx
    } = options

    this.#noServer = Boolean(noServer)
    this.#backlog = backlog
    this.#options = {
      path,
      maxPayload,
      subprotocols,
      verifyOrigin,
      zeroCopyBinary: Boolean(zeroCopyBinary),
      closeTimeoutMs,
      timers
    }

    if (typeof connectionListener === 'function') {
      this.on('connection', connectionListener)
    }

    if (!this.#noServer) {
      if (server) {
        if (typeof server.on !== 'function') {
          throw new TypeError('Expected an HTTP or HTTPS server instance')
        }
        this.#server = server
        this.#ownsServer = Boolean(closeServer)
      } else {
        const isTls = Boolean((key && cert) || pfx)
        this.#server = isTls
          ? https.createServer(options, defaultHttpHandler)
          : http.createServer(options, defaultHttpHandler)
        this.#ownsServer = true
      }

      this.#onUpgrade = (req, socket, head) => {
        this.handleUpgrade(req, socket, head, (ws, upgradeReq) => {
          this.emit('connection', ws, upgradeReq)
        })
      }
      this.#onServerError = (err) => this.emit('error', err)
      this.#onListening = () => this.emit('listening')
      this.#onServerClose = () => this.emit('close')
      this.#attachServer()
    }
  }

  #attachServer () {
    this.#server.on('upgrade', this.#onUpgrade)
    this.#server.on('error', this.#onServerError)
    this.#server.on('listening', this.#onListening)
    this.#server.on('close', this.#onServerClose)
  }

  #detachServer () {
    this.#server.off('upgrade', this.#onUpgrade)
    this.#server.off('error', this.#onServerError)
    this.#server.off('listening', this.#onListening)
    this.#server.off('close', this.#onServerClose)
  }

  get clients () {
    return this.#clients
  }

  get listening () {
    return Boolean(this.#server && this.#server.listening)
  }

  handleUpgrade (req, socket, head, callback) {
    if (this.#closed) {
      socket.destroy()
      return null
    }
    const result = performHandshake(req, socket, this.#options)
    if (result === null) return null

    const ws = new WebSocketConnection(socket, {
      maxPayload: this.#options.maxPayload,
      protocol: result.protocol,
      zeroCopyBinary: this.#options.zeroCopyBinary,
      closeTimeoutMs: this.#options.closeTimeoutMs,
      timers: this.#options.timers
    })
    this.#clients.add(ws)
    ws.once('close', () => {
      this.#clients.delete(ws)
    })
    callback(ws, req)
    ws.feedHead(head)
    return ws
  }

  broadcast (data, options = {}) {
    const maxBuffered = options.maxBufferedAmount ?? Infinity
    const framed = data?.[PREFRAMED] === true
      ? data
      : preframeMessage(data, options)
    let count = 0
    const targets = this.#clients.values().filter(
      (c) => c.readyState === 1 && c.bufferedAmount <= maxBuffered
    )
    for (const ws of targets) {
      ws.send(framed)
      count++
    }
    return count
  }

  listen (...args) {
    if (this.#noServer) {
      throw new Error('cannot listen on a noServer WebSocketServer')
    }
    if (this.#closed) {
      this.#closed = false
      this.#attachServer()
    }
    if (typeof args[0] === 'number') {
      if (args.length === 1) {
        this.#server.listen(args[0], undefined, this.#backlog)
      } else if (typeof args[1] === 'function') {
        this.#server.listen(args[0], undefined, this.#backlog, args[1])
      } else if (args.length === 2) {
        this.#server.listen(args[0], args[1], this.#backlog)
      } else if (typeof args[2] === 'function') {
        this.#server.listen(args[0], args[1], this.#backlog, args[2])
      } else {
        this.#server.listen(...args)
      }
    } else {
      this.#server.listen(...args)
    }
    return this
  }

  address () {
    return this.#server ? this.#server.address() : null
  }

  close (cb) {
    if (this.#closed) {
      if (typeof cb === 'function') cb()
      return this
    }
    this.#closed = true

    if (this.#server) {
      this.#detachServer()
    }

    for (const ws of this.#clients) {
      ws.terminate()
    }
    this.#clients.clear()

    if (this.#ownsServer && this.#server.listening) {
      this.#server.close((err) => {
        this.emit('close')
        if (typeof cb === 'function') cb(err)
      })
    } else {
      this.emit('close')
      if (typeof cb === 'function') cb()
    }
    return this
  }

  [Symbol.dispose] () {
    this.close()
  }
}

export function createServer (options, connectionListener) {
  return new WebSocketServer(options, connectionListener)
}

export function createServerFrom (server, options, connectionListener) {
  if (!server || typeof server.on !== 'function') {
    throw new TypeError('must provide server')
  }
  if (typeof options === 'function' || options === undefined) {
    ;[connectionListener, options] = [options, connectionListener]
  }
  return new WebSocketServer(
    { ...options, server, closeServer: options?.closeServer ?? true },
    connectionListener
  )
}
