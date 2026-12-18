import { equal, ok } from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { test } from 'yieldx'
import Default, {
  Server,
  WebSocketConnection,
  WebSocketServer,
  createServer,
  createServerFrom,
  preframeMessage
} from '../src/index.js'

export default async function * () {
  yield test`module exports`(function * () {
    yield test`WebSocketServer and Server alias extend EventEmitter`(() => {
      equal(typeof WebSocketServer, 'function')
      equal(Server, WebSocketServer)
      ok(WebSocketServer.prototype instanceof EventEmitter)
    })

    yield test`default export is WebSocketServer`(() => {
      equal(Default, WebSocketServer)
    })

    yield test`WebSocketConnection, createServer, createServerFrom, and preframeMessage are exported`(() => {
      equal(typeof WebSocketConnection, 'function')
      ok(WebSocketConnection.prototype instanceof EventEmitter)
      equal(typeof createServer, 'function')
      equal(typeof createServerFrom, 'function')
      equal(typeof preframeMessage, 'function')
    })

    yield test`can be loaded with require()`(() => {
      const wss = createRequire(import.meta.url)('../src/index.js')
      equal(wss.WebSocketServer, WebSocketServer)
      equal(wss.Server, Server)
      equal(wss.default, WebSocketServer)
      equal(wss.WebSocketConnection, WebSocketConnection)
      equal(wss.createServer, createServer)
      equal(wss.createServerFrom, createServerFrom)
      equal(wss.preframeMessage, preframeMessage)
    })
  })
}
