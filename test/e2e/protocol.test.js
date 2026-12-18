import { equal, rejects } from 'node:assert/strict'
import { test, wrap } from 'yieldx'
import { createServer } from '../../src/index.js'
import { address, close, connect, listen, receive } from '../helpers.js'

const withProtocolServer = (tests) => wrap(
  tests,
  async () => ({
    wss: await listen(createServer({
      subprotocols: (protocols) => protocols.includes('v2.wss') ? 'v2.wss' : false
    }, (ws, req) => ws.send(`${ws.protocol}:${req.url}`)), 0, '127.0.0.1')
  }),
  ({ wss }) => close(wss)
)

export default async function * () {
  yield test`subprotocol negotiation and origin verification`(function * () {
    yield * withProtocolServer([
      test`selects supported subprotocol and forwards request metadata`(async ({ wss }) => {
        const url = address(wss, 'ws', '/chat?room=1')
        equal(await receive(url, ['v1.wss', 'v2.wss']), 'v2.wss:/chat?room=1')
        const client = await connect(url, ['v1.wss', 'v2.wss'])
        try {
          equal(client.protocol, 'v2.wss')
        } finally {
          client.close()
        }
      }),

      test`rejects handshake when no offered subprotocol is accepted`(async ({ wss }) => {
        await rejects(connect(address(wss), ['unsupported.wss']))
      })
    ])

    yield test`verifyOrigin rejects disallowed origins with 403`(async () => {
      const wss = await listen(createServer({
        verifyOrigin: (origin, req) => req.url === '/allowed'
      }, (ws) => ws.send('ok')), 0, '127.0.0.1')
      try {
        await rejects(connect(address(wss, 'ws', '/denied')))
        equal(await receive(address(wss, 'ws', '/allowed')), 'ok')
      } finally {
        await close(wss)
      }
    })
  }, { timeout: 5000 })
}
