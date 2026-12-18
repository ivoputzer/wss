import { equal, throws } from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { rm } from 'node:fs/promises'
import { createServer as createHttpServer, get } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'yieldx'
import { Server, createServer, createServerFrom } from '../src/index.js'
import { address, cert, close, connect, key, listen, receive } from './helpers.js'

export default async function * () {
  yield test`Server`(async function * () {
    yield test`.listening goes false -> true -> false`(async () => {
      const wss = createServer()
      try {
        equal(wss.listening, false)
        await listen(wss, 0, '127.0.0.1')
        equal(wss.listening, true)
        await close(wss)
        equal(wss.listening, false)
      } finally {
        await close(wss)
      }
    })

    yield test`.listen() returns the instance and calls back on listening`(async () => {
      const wss = createServer()
      try {
        const { promise, resolve } = Promise.withResolvers()
        equal(wss.listen(0, '127.0.0.1', resolve), wss)
        await promise
        equal(wss.listening, true)
      } finally {
        await close(wss)
      }
    })

    yield test`.listen() accepts an options object`(async () => {
      const wss = await listen(createServer(), { port: 0, host: '127.0.0.1' })
      try {
        await connect(address(wss))
      } finally {
        await close(wss)
      }
    })

    yield test`.listen() binds to IPv6 loopback (::1)`(async () => {
      const wss = await listen(createServer({ key, cert }, (ws) => ws.send('ipv6')), 0, '::1')
      try {
        equal(wss.address().family, 'IPv6')
        equal(await receive(address(wss, 'wss')), 'ipv6')
      } finally {
        await close(wss)
      }
    })

    yield test`.listen() accepts a unix socket path`(async () => {
      const socketPath = join(tmpdir(), `wss-${process.pid}-${Date.now()}.sock`)
      const wss = await listen(createServer((ws) => ws.send('unix')), socketPath)
      try {
        const req = get({
          socketPath,
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': randomBytes(16).toString('base64')
          }
        })
        const [res, socket, head] = await once(req, 'upgrade')
        try {
          equal(res.statusCode, 101)
          const frame = head.length ? head : (await once(socket, 'data'))[0]
          equal(frame.subarray(2, 2 + frame[1]).toString(), 'unix')
        } finally {
          socket.destroy()
        }
      } finally {
        await close(wss)
        await rm(socketPath, { force: true })
      }
    })

    yield test`.close() terminates connected clients`(async () => {
      const wss = await listen(createServer(), 0, '127.0.0.1')
      try {
        const client = await connect(address(wss))
        const closed = once(client, 'close')
        await close(wss)
        const [{ code }] = await closed
        equal(code, 1006)
        equal(wss.clients.size, 0)
      } finally {
        await close(wss)
      }
    })

    yield test`.close() works without a callback`(async () => {
      const wss = await listen(createServer(), 0, '127.0.0.1')
      equal(wss.close(), wss)
      await once(wss, 'close')
    })

    yield test`.close() works without client tracking`(async () => {
      const wss = await listen(createServer({ clientTracking: false }), 0, '127.0.0.1')
      const client = await connect(address(wss))
      client.close()
      await once(client, 'close')
      await close(wss)
      equal(wss.listening, false)
    })

    yield test`.close() works without an underlying server`(async () => {
      const wss = new Server({ noServer: true })
      equal(wss.listening, false)
      await close(wss)
    })

    yield test`.listening goes false when the underlying server is closed directly`(async () => {
      const server = createHttpServer()
      const wss = await listen(createServerFrom(server), 0, '127.0.0.1')
      try {
        await close(server)
        equal(wss.listening, false)
      } finally {
        await close(wss)
      }
    })

    yield test`.listen() works again after .close()`(async () => {
      const wss = await listen(createServer((ws) => ws.send('again')), 0, '127.0.0.1')
      try {
        await close(wss)
        const { promise, resolve } = Promise.withResolvers()
        wss.listen(0, '127.0.0.1', resolve)
        await promise
        equal(wss.listening, true)
        const client = await connect(address(wss))
        const [{ data }] = await once(client, 'message')
        equal(data, 'again')
      } finally {
        await close(wss)
      }
    })

    yield test`.listen() throws a clear error without an underlying server`(async () => {
      const wss = new Server({ noServer: true })
      try {
        throws(() => wss.listen(0), { name: 'Error', message: /cannot listen/ })
      } finally {
        await close(wss)
      }
    })

    yield test`new Server({ port, host }) does not auto-bind until .listen() is called`(async () => {
      const wss = new Server({ port: 0, host: '127.0.0.1' })
      try {
        equal(wss.listening, false)
        equal(wss.address(), null)
        await listen(wss, 0, '127.0.0.1')
        equal(wss.listening, true)
      } finally {
        await close(wss)
      }
    })

    yield test`forwards errors from the underlying server`(async () => {
      const server = createHttpServer()
      const wss = createServerFrom(server)
      try {
        const error = new Error('boom')
        const received = once(wss, 'error')
        server.emit('error', error)
        const [err] = await received
        equal(err, error)
      } finally {
        await close(wss)
      }
    })
  }, { timeout: 5000 })
}
