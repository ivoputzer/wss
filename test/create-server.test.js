import { deepEqual, equal, ok, rejects } from 'node:assert/strict'
import { once } from 'node:events'
import { STATUS_CODES } from 'node:http'
import { fuzz, test, wrap } from 'yieldx'
import { Server, createServer } from '../index.js'
import { address, agent, cert, close, connect, key, listen, passphrase, pfx, receive } from './helpers.js'

const withServer = (tests, options) => wrap(
  tests,
  async () => ({ wss: await listen(createServer(options), 0, '127.0.0.1') }),
  ({ wss }) => close(wss)
)

export default async function * () {
  yield test`createServer([options][, connectionListener])`(async function * () {
    yield test`returns a Server`(async () => {
      const wss = createServer()
      try {
        ok(wss instanceof Server)
      } finally {
        await close(wss)
      }
    })

    yield test`accepts connectionListener as the only argument`(async () => {
      const wss = await listen(createServer((ws) => ws.send('welcome')), 0, '127.0.0.1')
      try {
        const client = await connect(address(wss))
        const [{ data }] = await once(client, 'message')
        equal(data, 'welcome')
      } finally {
        await close(wss)
      }
    })

    yield test`echoes messages through the native WebSocket client`(async () => {
      const wss = await listen(createServer({}, (ws) => ws.on('message', (data) => ws.send(data.toString()))), 0, '127.0.0.1')
      try {
        const client = await connect(address(wss))
        client.send('ping')
        const [{ data }] = await once(client, 'message')
        equal(data, 'ping')
      } finally {
        await close(wss)
      }
    })

    yield test`creates an https server when key and cert are provided`(async () => {
      const wss = await listen(createServer({ key, cert }, (ws) => ws.send('secure')), 0, '127.0.0.1')
      const dispatcher = agent({ ca: cert })
      try {
        equal(await receive(address(wss, 'wss'), { ca: cert }), 'secure')
        const res = await fetch(address(wss, 'https'), { dispatcher })
        equal(res.status, 426)
      } finally {
        await dispatcher.close()
        await close(wss)
      }
    })

    yield test`creates an https server when pfx is provided`(async () => {
      const wss = await listen(createServer({ pfx, passphrase }, (ws) => ws.send('secure')), 0, '127.0.0.1')
      try {
        equal(await receive(address(wss, 'wss'), { ca: cert }), 'secure')
      } finally {
        await close(wss)
      }
    })

    yield test`plain http requests get 426 Upgrade Required`(function * () {
      yield * withServer(fuzz(
        ['GET', 'POST', 'PUT', 'DELETE', 'HEAD'],
        (method) => `${method} responds 426`,
        async (method, { wss }) => {
          const res = await fetch(address(wss, 'http'), { method })
          equal(res.status, 426)
          equal(res.headers.get('content-type'), 'text/plain')
          equal(res.headers.get('content-length'), String(STATUS_CODES[426].length))
          equal(await res.text(), method === 'HEAD' ? '' : STATUS_CODES[426])
        }
      ))
    })

    yield test`forwards options to WebSocketServer`(function * () {
      yield * withServer([
        test`path`(async ({ wss }) => {
          await rejects(connect(address(wss, 'ws', '/other')))
          const client = await connect(address(wss, 'ws', '/ws'))
          equal(client.readyState, WebSocket.OPEN)
        })
      ], { path: '/ws' })

      yield * withServer([
        test`maxPayload`(async ({ wss }) => {
          const [[ws], client] = await Promise.all([once(wss, 'connection'), connect(address(wss))])
          const errored = once(ws, 'error')
          const closed = once(client, 'close')
          client.send('x'.repeat(16))
          const [[{ code }], [event]] = await Promise.all([errored, closed])
          equal(code, 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH')
          equal(event.code, 1009)
        })
      ], { maxPayload: 8 })
    })

    yield test`does not mutate the options object`(async () => {
      const options = Object.freeze({ maxPayload: 8 })
      const wss = createServer(options)
      try {
        deepEqual(options, { maxPayload: 8 })
      } finally {
        await close(wss)
      }
    })

    yield test`accepts port and host options without throwing`(async () => {
      const wss = createServer({ port: 0, host: '127.0.0.1' })
      try {
        await listen(wss, 0, '127.0.0.1')
        await connect(address(wss))
      } finally {
        await close(wss)
      }
    })
  }, { timeout: 5000 })
}
