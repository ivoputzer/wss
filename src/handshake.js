import { createHash } from 'node:crypto'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const KEY_RE = /^[A-Za-z0-9+/]{22}==$/
const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const noop = () => {}

const RES_400 = 'HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
const RES_403 = 'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
const RES_404 = 'HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
const RES_426 =
  'HTTP/1.1 426 Upgrade Required\r\n' +
  'Content-Length: 0\r\n' +
  'Connection: close\r\n' +
  'Sec-WebSocket-Version: 13\r\n\r\n'

export function computeAcceptKey (key) {
  return createHash('sha1').update(key + WS_GUID).digest('base64')
}

function rejectUpgrade (socket, response) {
  socket.write(response)
  socket.destroy()
  return null
}

function isHttp11OrAbove (httpVersion) {
  if (typeof httpVersion !== 'string') return false
  const dot = httpVersion.indexOf('.')
  if (dot === -1) return false
  const major = Number(httpVersion.slice(0, dot))
  const minor = Number(httpVersion.slice(dot + 1))
  if (major > 1) return true
  return major === 1 && minor >= 1
}

function extractPathname (rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl === '') return '/'
  const qIdx = rawUrl.indexOf('?')
  const clean = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
  if (clean.startsWith('/')) return clean
  const schemeIdx = clean.indexOf('://')
  if (schemeIdx === -1) return clean
  const slashIdx = clean.indexOf('/', schemeIdx + 3)
  return slashIdx === -1 ? '/' : clean.slice(slashIdx)
}

function negotiateProtocol (header, subprotocols, req) {
  if (typeof header !== 'string' || !subprotocols) return ''
  const requested = []
  for (const raw of header.split(',')) {
    const token = raw.trim()
    if (!TOKEN_RE.test(token)) return null
    requested.push(token)
  }
  if (typeof subprotocols === 'function') {
    const picked = subprotocols(requested, req)
    if (picked === '' || picked === false || picked === null || picked === undefined) {
      return ''
    }
    if (typeof picked !== 'string' || !TOKEN_RE.test(picked) || !requested.includes(picked)) {
      return null
    }
    return picked
  }
  const allowed = subprotocols instanceof Set
    ? subprotocols
    : new Set(subprotocols)
  return requested.values().find((p) => allowed.has(p)) ?? ''
}

export function performHandshake (req, socket, options = {}) {
  if (socket.destroyed) return null
  socket.on('error', noop)

  if (req.method !== 'GET' || !isHttp11OrAbove(req.httpVersion)) {
    return rejectUpgrade(socket, RES_400)
  }

  const upgrade = req.headers.upgrade
  if (typeof upgrade !== 'string' || upgrade.trim().toLowerCase() !== 'websocket') {
    return rejectUpgrade(socket, RES_400)
  }

  const connection = req.headers.connection
  const hasUpgradeToken = typeof connection === 'string' &&
    connection.split(',').values().some((t) => t.trim().toLowerCase() === 'upgrade')
  if (!hasUpgradeToken) {
    return rejectUpgrade(socket, RES_400)
  }

  const version = req.headers['sec-websocket-version']
  if (typeof version !== 'string') {
    return rejectUpgrade(socket, RES_400)
  }
  if (version.trim() !== '13') {
    return rejectUpgrade(socket, RES_426)
  }

  const rawKey = req.headers['sec-websocket-key']
  if (typeof rawKey !== 'string') {
    return rejectUpgrade(socket, RES_400)
  }
  const key = rawKey.trim()
  if (!KEY_RE.test(key)) {
    return rejectUpgrade(socket, RES_400)
  }

  if (options.path !== null && options.path !== undefined) {
    if (extractPathname(req.url) !== options.path) {
      return rejectUpgrade(socket, RES_404)
    }
  }

  if (typeof options.verifyOrigin === 'function') {
    if (!options.verifyOrigin(req.headers.origin, req)) {
      return rejectUpgrade(socket, RES_403)
    }
  }

  const protocol = negotiateProtocol(
    req.headers['sec-websocket-protocol'],
    options.subprotocols,
    req
  )
  if (protocol === null) {
    return rejectUpgrade(socket, RES_400)
  }

  socket.setNoDelay(true)

  const accept = computeAcceptKey(key)
  let response =
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n`
  if (protocol !== '') {
    response += `Sec-WebSocket-Protocol: ${protocol}\r\n`
  }
  response += '\r\n'
  socket.write(response)

  return { protocol }
}
