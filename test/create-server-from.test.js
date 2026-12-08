import { deepEqual, equal, ok, rejects, throws } from 'node:assert/strict'
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { test } from 'yieldx'
import { Server, createServerFrom } from '../index.js'
import { address, cert, close, connect, key, listen, receive } from './helpers.js'

export default async function * () {
  yield test`createServerFrom(server[, connectionListener][, options])`(async function * () {
    yield test`throws when no server is given`(() => {
      throws(() => createServerFrom(), /must provide server/)
    })

    yield test`wraps an http.Server`(async () => {
      const server = createHttpServer()
      const wss = createServerFrom(server, (ws) => ws.send('welcome'))
      try {
        ok(wss instanceof Server)
        await listen(server, 0, '127.0.0.1')
        const client = await connect(address(server))
        const [{ data }] = await once(client, 'message')
        equal(data, 'welcome')
      } finally {
        await close(wss)
      }
    })

    yield test`emits connection when no listener is given`(async () => {
      const server = createHttpServer()
      const wss = createServerFrom(server)
      try {
        await listen(server, 0, '127.0.0.1')
        const [[ws]] = await Promise.all([once(wss, 'connection'), connect(address(server))])
        equal(ws.readyState, WebSocket.OPEN)
      } finally {
        await close(wss)
      }
    })

    yield test`wraps an https.Server`(async () => {
      const server = createHttpsServer({ key, cert })
      const wss = createServerFrom(server, (ws) => ws.send('secure'))
      try {
        await listen(server, 0, '127.0.0.1')
        equal(await receive(address(server, 'wss'), { ca: cert }), 'secure')
      } finally {
        await close(wss)
      }
    })

    yield test`keeps existing request listeners`(async () => {
      const server = createHttpServer((req, res) => res.end('ok'))
      const wss = createServerFrom(server, (ws) => ws.send('welcome'))
      try {
        await listen(server, 0, '127.0.0.1')
        const res = await fetch(address(server, 'http'))
        equal(res.status, 200)
        equal(await res.text(), 'ok')
        const client = await connect(address(server))
        const [{ data }] = await once(client, 'message')
        equal(data, 'welcome')
      } finally {
        await close(wss)
      }
    })

    yield test`reflects the state of an already listening server`(async () => {
      const server = await listen(createHttpServer(), 0, '127.0.0.1')
      const wss = createServerFrom(server)
      try {
        equal(wss.listening, true)
      } finally {
        await close(wss)
      }
      equal(server.listening, false)
    })

    yield test`forwards options without mutating them`(async () => {
      const options = Object.freeze({ path: '/ws' })
      const server = createHttpServer()
      const wss = createServerFrom(server, undefined, options)
      try {
        deepEqual(options, { path: '/ws' })
        await listen(server, 0, '127.0.0.1')
        await rejects(connect(address(server, 'ws', '/other')))
        await connect(address(server, 'ws', '/ws'))
      } finally {
        await close(wss)
      }
    })
  }, { timeout: 5000 })
}
