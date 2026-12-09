import { once } from 'node:events'
import { readFileSync } from 'node:fs'

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url))

export const key = fixture('key.pem')
export const cert = fixture('cert.pem')
export const pfx = fixture('cert.pfx')
export const passphrase = 'wss'

try {
  // triggers lazy setup of node's built-in undici global dispatcher
  // eslint-disable-next-line no-new
  new WebSocket('')
} catch {}

const Agent = (
  globalThis[Symbol.for('undici.globalDispatcher.2')] ??
  globalThis[Symbol.for('undici.globalDispatcher.1')]
).constructor

export const agent = (connect) => new Agent({ connect })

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

export function connect (url, options) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options)
    ws.addEventListener('open', () => resolve(ws), { once: true })
    ws.addEventListener('error', (event) => reject(event.error ?? new Error(`cannot connect to ${url}`)), { once: true })
  })
}

export async function receive (url, connectOptions) {
  const dispatcher = connectOptions ? agent(connectOptions) : undefined
  const ws = new WebSocket(url, dispatcher ? { dispatcher } : undefined)
  try {
    const [{ data }] = await once(ws, 'message')
    return data
  } finally {
    ws.close()
    await dispatcher?.close()
  }
}
