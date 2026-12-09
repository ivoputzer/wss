import { deepEqual, equal } from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { test } from 'yieldx'
import { createServer } from '../../index.js'
import { address, close, connect, listen } from '../helpers.js'

const frames = [
  ['empty text frame', ''],
  ['multibyte utf-8 frame', '🎉 Ümläüt 漢字'],
  ['medium text frame (>125B 16-bit length)', 'x'.repeat(512)],
  ['binary frame (64 KiB)', new Uint8Array(randomBytes(65_536))],
  ['large binary frame (>64 KiB 64-bit length)', new Uint8Array(randomBytes(70_000))]
]

export default async function * () {
  yield test`multi-frame stream with perMessageDeflate`(async function * () {
    const wss = await listen(createServer({ perMessageDeflate: true }, (ws) => {
      ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary }))
    }), 0, '127.0.0.1')

    const client = await connect(address(wss))
    client.binaryType = 'arraybuffer'

    try {
      for (const [label, payload] of frames) {
        const reply = once(client, 'message')
        client.send(payload)
        const [{ data }] = await reply

        yield test`roundtrips ${label}`(() => {
          if (typeof payload === 'string') {
            equal(data, payload)
          } else {
            deepEqual(new Uint8Array(data), payload)
          }
        })
      }

      const closed = once(client, 'close')
      client.close(1000, 'done')
      const [{ code, reason, wasClean }] = await closed

      yield test`completes clean 1000 close handshake`(() => {
        equal(wasClean, true)
        equal(code, 1000)
        equal(reason, 'done')
      })
    } finally {
      client.close()
      await close(wss)
    }
  }, { timeout: 5000 })
}
