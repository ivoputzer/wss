import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { get } from 'node:https'
import NodeWebSocket from 'ws'

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url))

export const key = fixture('key.pem')
export const cert = fixture('cert.pem')
export const pfx = fixture('cert.pfx')
export const passphrase = 'wss'

export async function listen (server, ...args) {
  server.listen(...args)
  await once(server, 'listening')
  return server
}

export function close (server) {
  return new Promise((resolve, reject) => {
    server.close((err) => err ? reject(err) : resolve())
  })
}

export function address (server, protocol = 'ws', path = '/') {
  const { port } = server.address()
  return `${protocol}://127.0.0.1:${port}${path}`
}

// node's global WebSocket client, independent from `ws`
export function connect (url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    ws.addEventListener('open', () => resolve(ws), { once: true })
    ws.addEventListener('error', (event) => reject(event.error ?? new Error(`cannot connect to ${url}`)), { once: true })
  })
}

// `ws` client, used where the global WebSocket cannot reach (custom CA, unix sockets)
// listens for the first message before the handshake completes to avoid races
export async function receive (url, options) {
  const ws = new NodeWebSocket(url, options)
  try {
    const [data] = await once(ws, 'message')
    return data.toString()
  } finally {
    ws.terminate()
  }
}

export function request (url, options) {
  return new Promise((resolve, reject) => {
    get(url, options, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    }).on('error', reject)
  })
}
