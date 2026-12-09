import { equal, ok, rejects } from 'node:assert/strict'
import { test, wrap } from 'yieldx'
import { createServer } from '../../index.js'
import { address, close, connect, listen, receive } from '../helpers.js'

const withProtocolServer = (tests) => wrap(
  tests,
  async () => ({
    wss: await listen(createServer({
      handleProtocols: (protocols) => protocols.has('v2.wss') ? 'v2.wss' : false
    }, (ws, req) => ws.send(`${ws.protocol}:${req.url}`)), 0, '127.0.0.1')
  }),
  ({ wss }) => close(wss)
)

export default async function * () {
  yield test`subprotocol negotiation`(function * () {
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
      }),

      test`emits headers event before completing handshake`(async ({ wss }) => {
        let captured
        wss.on('headers', (headers, req) => {
          headers.push('X-Wss-Test: 1')
          captured = { headers: [...headers], url: req.url }
        })
        const client = await connect(address(wss, 'ws', '/handshake'), ['v2.wss'])
        try {
          equal(client.protocol, 'v2.wss')
          equal(captured.url, '/handshake')
          ok(captured.headers.includes('X-Wss-Test: 1'))
        } finally {
          client.close()
        }
      })
    ])
  }, { timeout: 5000 })
}
