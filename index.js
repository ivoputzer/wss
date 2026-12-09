import { createServer as createHttpServer, STATUS_CODES } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { WebSocketServer } from 'ws'

export class Server extends WebSocketServer {
  #server

  constructor (options, callback) {
    const server = options?.server
    super(server ? { ...options, port: null, server: null, noServer: true } : options, callback)
    this.#server = server
    this.listening = Boolean(server?.listening)
    if (server) {
      const emitConnection = this.emit.bind(this, 'connection')
      server.on('listening', () => {
        this.listening = true
        this.emit('listening')
      })
      server.on('close', () => {
        this.listening = false
        this.emit('close')
      })
      server.on('error', this.emit.bind(this, 'error'))
      server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head, emitConnection))
    }
  }

  address () {
    return this.#server ? this.#server.address() : super.address()
  }

  listen (...args) {
    if (!this.#server) throw new Error('cannot listen without an underlying server')
    this.#server.listen(...args)
    return this
  }

  close (callback = () => {}) {
    for (const client of this.clients ?? []) client.terminate()
    if (!this.#server) super.close(callback)
    else if (this.#server.listening) this.#server.close(callback)
    else queueMicrotask(callback)
    return this
  }
}

export function createServerFrom (server, connectionListener, options = {}) {
  if (server === undefined) throw new Error('must provide server')
  const wss = new Server({ ...options, server })
  return connectionListener ? wss.on('connection', connectionListener) : wss
}

export function createServer (options = {}, connectionListener) {
  if (typeof options === 'function') [options, connectionListener] = [{}, options]
  const secure = (options.key && options.cert) || options.pfx
  const server = (secure ? createHttpsServer : createHttpServer)(options, upgradeRequired)
  return createServerFrom(server, connectionListener, options)
}

function upgradeRequired (req, res) {
  const body = STATUS_CODES[426]
  res.writeHead(426, { 'content-length': Buffer.byteLength(body), 'content-type': 'text/plain' })
  res.end(body)
}

export default Server
