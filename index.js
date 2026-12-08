import { createServer as createHttpServer, STATUS_CODES } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { WebSocketServer } from 'ws'

export class Server extends WebSocketServer {
  #server

  constructor (options, callback) {
    super(options, callback)
    this.#server = options.server
    this.listening = Boolean(this.#server?.listening)
    this.on('listening', () => { this.listening = true })
  }

  listen (...args) {
    this.#server.listen(...args)
    return this
  }

  close (callback = () => {}) {
    for (const client of this.clients ?? []) client.terminate()
    super.close(() => {
      const done = (err) => {
        this.listening = false
        callback(err)
      }
      this.#server?.listening ? this.#server.close(done) : done()
    })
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
  res.writeHead(426, {
    'content-length': Buffer.byteLength(body),
    'content-type': 'text/plain'
  })
  res.end(body)
}

export default Server
