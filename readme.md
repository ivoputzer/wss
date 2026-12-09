
[![ci](https://img.shields.io/github/actions/workflow/status/ivoputzer/wss/ci.yml?style=flat-square&label=ci)](https://github.com/ivoputzer/wss/actions/workflows/ci.yml)
[![cd](https://img.shields.io/github/actions/workflow/status/ivoputzer/wss/cd.yml?style=flat-square&label=cd)](https://github.com/ivoputzer/wss/actions/workflows/cd.yml)
[![dependencies](https://img.shields.io/badge/dependencies-1-blue.svg?style=flat-square&colorB=44CC11)](package.json)
[![linter](https://img.shields.io/badge/coding%20style-neostandard-brightgreen.svg?style=flat-square)](https://github.com/neostandard/neostandard)
[![semver](https://img.shields.io/badge/semver-testbump-brightgreen.svg?style=flat-square)](https://github.com/ivoputzer/testbump)
[![coverage](https://img.shields.io/coveralls/ivoputzer/wss.svg?style=flat-square)](https://coveralls.io/github/ivoputzer/wss)
[![node](https://img.shields.io/badge/node-22.16%2B-blue.svg?style=flat-square)](https://nodejs.org/docs/latest-v22.x/api)
[![version](https://img.shields.io/npm/v/wss.svg?style=flat-square&colorB=007EC6)](https://www.npmjs.com/package/wss)
[![license](https://img.shields.io/badge/license-WTFNMFPL-blue.svg?style=flat-square&colorB=007EC6)](https://spdx.org/licenses/WTFNMFPL)

# wss

Wrapper built upon [ws](https://www.npmjs.com/package/ws) module that provides standard server api only.

```sh
npm install wss
```

#### usage with server creation
```javascript
import { createServer } from 'wss'

createServer(function connectionListener (ws) {
  ws.send('welcome!')
  ws.on('message', (data) => {
    ws.send(data.toString()) // echo-server
  })
})
.listen(8080, function () {
  const { address, port } = this.address() // this is the http[s].Server
  console.log('listening on %s:%d', address, port)
})
```

#### usage with existent server
```javascript
import { createServer } from 'node:http'
import { createServerFrom } from 'wss'

const http = createServer((req, res) => res.end('hello'))
createServerFrom(http, function connectionListener (ws) {
  ws.send('welcome!')
})
http.listen(8080)
```

`wss` is an es module. `require('wss')` works as well, since node supports `require(esm)`.

### wss.createServer([options][, connectionListener])
returns a new `Server`. an `https` server is created when `key` and `cert` (or `pfx`) are provided, otherwise it falls back to `http`. `options` are passed to the underlying server and to [`WebSocketServer`](https://github.com/websockets/ws/blob/master/doc/ws.md#new-websocketserveroptions-callback) (`path`, `maxPayload`, `perMessageDeflate`, `handleProtocols`, `clientTracking`, ...), without binding automatically (`port`, `host`, and `noServer` are ignored in favor of explicit `server.listen(...)`). plain http requests are answered with `426 Upgrade Required`. `connectionListener` is added to the `connection` event.

```javascript
import { readFileSync } from 'node:fs'
import { createServer } from 'wss'

createServer({
  key: readFileSync('key.pem'),
  cert: readFileSync('cert.pem'),
  path: '/ws',
  maxPayload: 64 * 1024
}, (ws) => ws.send('secure!')).listen(8443)
```

### wss.createServerFrom(server[, connectionListener][, options])
returns a new `Server` attached to an existing `http.Server` or `https.Server`. existing request listeners are left untouched. throws if no server is given.

### wss.Server
extends `WebSocketServer` from [ws](https://www.npmjs.com/package/ws) and forwards `listening`, `close`, and `error` events from the underlying `http.Server` or `https.Server`. also exported as default.

#### server.listen(...args)
same signatures as [`net.Server.listen()`](https://nodejs.org/api/net.html#serverlisten): port, host, backlog, options object, unix socket path or handle. throws if the `Server` was constructed directly without an underlying `server`. returns the `Server`.

#### server.address()
returns the bound address `{ address, family, port }` (or unix socket path string, or `null` before listening) from the underlying server.

#### server.listening
`true` once the underlying server is listening, `false` once it closes (including when closed directly via `httpServer.close()`).

#### server.close([callback])
terminates connected clients and closes the underlying server. like `net.Server`, a closed `Server` can be restarted by calling `server.listen(...)` again. returns the `Server`.

### upgrading from v3
- requires node `>=22.16.0`.
- ships as es module (`require()` keeps working via `require(esm)`).
- uses `ws` v8. see the [ws changelog](https://github.com/websockets/ws/releases) for client-facing changes, e.g. text messages arrive as `Buffer`.
- `listen()` returns the `Server` instead of the underlying `http[s].Server`.
- `createServer(options)` now forwards `options` to `WebSocketServer`.
