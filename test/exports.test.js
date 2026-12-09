import { equal, ok } from 'node:assert/strict'
import { createRequire } from 'node:module'
import { WebSocketServer } from 'ws'
import { test } from 'yieldx'
import Default, { Server, createServer, createServerFrom } from '../index.js'

export default async function * () {
  yield test`module exports`(function * () {
    yield test`Server is a class extending ws.WebSocketServer`(() => {
      equal(typeof Server, 'function')
      ok(Server.prototype instanceof WebSocketServer)
    })

    yield test`default export is Server`(() => {
      equal(Default, Server)
    })

    yield test`createServer and createServerFrom are functions`(() => {
      equal(typeof createServer, 'function')
      equal(typeof createServerFrom, 'function')
    })

    yield test`does not change WebSocketServer.prototype`(() => {
      equal(Object.hasOwn(WebSocketServer.prototype, 'listen'), false)
      equal('listening' in WebSocketServer.prototype, false)
      equal(WebSocketServer.prototype.close, Object.getPrototypeOf(Server.prototype).close)
    })

    yield test`can be loaded with require()`(() => {
      const wss = createRequire(import.meta.url)('../index.js')
      equal(wss.Server, Server)
      equal(wss.createServer, createServer)
      equal(wss.createServerFrom, createServerFrom)
    })
  })
}
