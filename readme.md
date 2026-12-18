
[![ci](https://img.shields.io/github/actions/workflow/status/ivoputzer/wss/ci.yml?style=flat-square&label=ci)](https://github.com/ivoputzer/wss/actions/workflows/ci.yml)
[![cd](https://img.shields.io/github/actions/workflow/status/ivoputzer/wss/cd.yml?style=flat-square&label=cd)](https://github.com/ivoputzer/wss/actions/workflows/cd.yml)
[![dependencies](https://img.shields.io/badge/dependencies-0-blue.svg?style=flat-square&colorB=44CC11)](package.json)
[![linter](https://img.shields.io/badge/coding%20style-neostandard-brightgreen.svg?style=flat-square)](https://github.com/neostandard/neostandard)
[![semver](https://img.shields.io/badge/semver-testbump-brightgreen.svg?style=flat-square)](https://github.com/ivoputzer/testbump)
[![coverage](https://img.shields.io/coveralls/ivoputzer/wss.svg?style=flat-square)](https://coveralls.io/github/ivoputzer/wss)
[![node](https://img.shields.io/badge/node-22.16%2B-blue.svg?style=flat-square)](https://nodejs.org/docs/latest-v22.x/api)
[![version](https://img.shields.io/npm/v/wss.svg?style=flat-square&colorB=007EC6)](https://www.npmjs.com/package/wss)
[![license](https://img.shields.io/badge/license-WTFNMFPL-blue.svg?style=flat-square&colorB=007EC6)](https://spdx.org/licenses/WTFNMFPL)

# wss

Zero-dependency **RFC 6455** WebSocket server for Node.js (`>=22.16.0`).

- **Zero runtime dependencies & zero `node:buffer` in `src/`** — pure `Uint8Array`, `Uint32Array`, `DataView`, `TextEncoder`, and fatal streaming `TextDecoder`.
- **$O(N)$ multi-chunk parser & endian-neutral 32-bit SWAR unmasking** — parses unstraddled frames in-place with zero allocations, queues straddled chunks in $O(N)$ without Slow-Loris reallocation bombs, and unmasks 4 bytes per iteration (`IS_LE` portable `Uint32Array` XOR).
- **Safe slab-pinning protection by default + `{ zeroCopyBinary: true }` opt-in** — slices incoming binary payloads out of 64 KiB TCP read slabs by default so retained messages never pin slabs or leak adjacent frames, with opt-in zero-copy `subarray` views for transient consumers.
- **Zero-copy `cork`/`uncork` large frames & backpressure-aware pre-framed broadcast** — frames above `1 KiB` coalesce header + payload via `socket.cork()`; `wss.broadcast(data, { maxBufferedAmount })` frames once and skips stalled peers exceeding `maxBufferedAmount`.
- **Adversarial & RFC 6455 hardened** — streaming `{ fatal: true }` UTF-8 validation (`1007` fast-fail on leading fragments), interleaved control frames mid-fragmentation, strict wire close-code validation (`1002`), pre-allocation `maxPayload` / 64-bit length guards (`1009`), subprotocol token/offer verification, handshake `EPIPE` guards, and automatic `closeTimeoutMs` teardown.

```sh
npm install wss
```

#### usage with server creation
```javascript
import { createServer } from 'wss'

createServer({ subprotocols: ['chat.v1'] }, function connectionListener (ws, req) {
  ws.send(JSON.stringify({ type: 'welcome', url: req.url }))

  ws.on('message', (data, isBinary) => {
    if (!isBinary && data === '/ping-all') {
      this.broadcast('announcement', { maxBufferedAmount: 65536 })
      return
    }
    ws.send(data) // echo-server (string for text, Uint8Array for binary)
  })
})
  .listen(8080, '127.0.0.1', function () {
    const { address, port } = this.address()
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
}, { path: '/ws' })
http.listen(8080)
```

#### manual upgrade routing (`noServer: true`)
```javascript
import { createServer } from 'node:http'
import { WebSocketServer } from 'wss'

const wss = new WebSocketServer({ noServer: true })
wss.on('connection', (ws, req) => ws.send(`hello ${req.url}`))

const server = createServer()
server.on('upgrade', (req, socket, head) => {
  if (req.url === '/realtime') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req)
    })
  } else {
    socket.destroy()
  }
})
```

`wss` is an es module with bundled static TypeScript declarations (`index.d.ts`). `require('wss')` works as well via `require(esm)`.

### wss.createServer([options][, connectionListener])
returns a new `WebSocketServer` (also exported as `Server` and `default`). an `https` server is created when `key` and `cert` (or `pfx`) are provided, otherwise it falls back to `http`. `options` are forwarded to the underlying `http[s].Server` and to `WebSocketServer` (`path`, `maxPayload`, `subprotocols`, `verifyOrigin`, `zeroCopyBinary`, `closeTimeoutMs`, `backlog`), without auto-binding (`port` and `host` are ignored in favor of explicit `server.listen(...)`). plain http requests are answered with `426 Upgrade Required` (including `Sec-WebSocket-Version: 13` and empty body on `HEAD`). `connectionListener` is added to the `connection` event.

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
also accepts `(server, options[, connectionListener])`. returns a new `WebSocketServer` attached to an existing `http.Server` or `https.Server` without mutating `options`. existing request listeners are left untouched. `closeServer` defaults to `true` (closing `server` on `wss.close()`); pass `{ closeServer: false }` to detach upgrade/error listeners on `wss.close()` while leaving `server` listening. throws if no server is given.

### wss.WebSocketServer / wss.Server
extends `EventEmitter` and forwards `listening`, `close`, and `error` events from the underlying `http.Server` or `https.Server`. also exported as `Server` and `default`, and supports `[Symbol.dispose]()` (`using` on Node `>=24`).

- **options**:
  - `server = null` / `noServer = false` / `closeServer = true`
  - `path = null` — exact pathname filter (normalizes query strings and absolute-form URIs; rejects mismatches with `404`).
  - `maxPayload = 10485760` — max single-frame or cumulative fragmented payload bytes (`1009` fast-fail pre-allocation; emits `RangeError` with `code = 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'` when an `'error'` listener is attached).
  - `subprotocols = null` — `Array`, `Set`, or `(requested, req) => chosen` selector (validated against offered RFC 6455 tokens).
  - `verifyOrigin = null` — `(origin, req) => boolean` (`403` on `false`).
  - `zeroCopyBinary = false` — emit transient zero-copy `Uint8Array` views over read chunks instead of safe `.slice()` copies.
  - `closeTimeoutMs = 5000` — force-terminates sockets that fail to complete a server-initiated close handshake in time (`0` disables).
  - `backlog = 511`, plus standard `http.createServer` / `https.createServer` options (`key`, `cert`, `pfx`, `passphrase`, ...).
- **`server.clients`** — `Set<WebSocketConnection>` of active connections.
- **`server.listening`** — `true` once the underlying server is listening, `false` once it closes (including when closed directly via `httpServer.close()`).
- **`server.listen(...args)`** — same signatures as [`net.Server.listen()`](https://nodejs.org/api/net.html#serverlisten): port, host, backlog, options object, unix socket path, or handle. throws if constructed with `{ noServer: true }`. returns the `WebSocketServer`.
- **`server.address()`** — returns the bound address `{ address, family, port }` (or unix socket path string, or `null` before listening).
- **`server.broadcast(data[, { maxBufferedAmount = Infinity, binary, fin }])`** — frames `data` once and writes to every `OPEN` client with `ws.bufferedAmount <= maxBufferedAmount`. returns the count of recipients.
- **`server.handleUpgrade(req, socket, head, callback)`** — performs the RFC 6455 HTTP/1.1 upgrade and feeds pipelined `head` bytes.
- **`server.close([callback])`** — terminates connected clients, detaches upgrade listeners, and closes the underlying server (when `closeServer` is enabled). like `net.Server`, a closed `WebSocketServer` can be restarted by calling `server.listen(...)` again. returns the `WebSocketServer`.

### wss.WebSocketConnection
- **constants**: `CONNECTING = 0`, `OPEN = 1`, `CLOSING = 2`, `CLOSED = 3` (static and instance).
- **properties**: `readyState`, `protocol`, `bufferedAmount`, `remoteAddress`.
- **methods**: `ws.send(data[, options][, cb])`, `ws.ping([data][, cb])`, `ws.pong([data][, cb])`, `ws.close([code = 1000][, reason = ''])`, `ws.terminate()`, `ws[Symbol.dispose]()`.
- **events**: `'message'` `(data, isBinary)`, `'ping'` `(Uint8Array)`, `'pong'` `(Uint8Array)`, `'close'` `(code, reason)`, `'error'` `(Error)`, `'drain'`.

### wss.preframeMessage(data[, { binary, fin }])
pre-encodes an unmasked server frame once as a `Uint8Array` tagged for zero-copy reuse across `ws.send(framed)` or `wss.broadcast(framed)`.

### scope & non-goals
- **server-only RFC 6455 engine**: `wss` implements the server side of RFC 6455 exclusively. pair it with Node.js's built-in global `WebSocket` client (`node >= 22.16`).
- **no `permessage-deflate` (RFC 7692)**: compression extensions are intentionally omitted to eliminate per-connection `zlib` context memory overhead (~300 KiB per socket), CPU serialization bottlenecks, and decompression-bomb DoS attack surface.
- **pure JS safety & auditability**: `wss` targets zero-dependency auditability, strict RFC 6455 security invariants, and zero native build toolchains.

### benchmarks
Measured via `npm run bench` ([throughput.js](./bench/throughput.js)) over live loopback TCP sockets on Node.js `v26.15.0` (`darwin-arm64`):

| Workload | Frames | Payload | Time (ms) | Throughput (`msgs/sec`) | Bandwidth (`MB/s`) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Echo `64 B` (UTF-8 JSON) | 100,000 | `64 B` | `110.0` | **909,355** | `55.50` |
| Echo `64 B` (Binary, safe slice) | 100,000 | `64 B` | `107.1` | **933,930** | `57.00` |
| Echo `64 B` (Binary, `zeroCopyBinary`) | 100,000 | `64 B` | `62.6` | **1,598,074** | `97.54` |
| Echo `4 KiB` (Binary, safe slice) | 100,000 | `4,096 B` | `308.8` | **323,802** | `1,264.85` |
| Echo `4 KiB` (Binary, `zeroCopyBinary`) | 100,000 | `4,096 B` | `201.2` | **496,926** | `1,941.12` |
| Echo `64 KiB` (Binary, safe slice) | 100,000 | `65,536 B` | `2,970.0` | **33,671** | `2,104.41` |
| Echo `64 KiB` (Binary, `zeroCopyBinary`) | 100,000 | `65,536 B` | `3,239.3` | **30,871** | `1,929.45` |
| Broadcast `1 -> 200` (UTF-8 JSON) | 400,000 | `256 B` | `866.9` | **461,403** | `112.65` |

#### head-to-head vs `ws` (`npx -p ws npm run bench:compare`)
`ws` is not installed as a dependency; run the comparison on demand via `npx -p ws npm run bench:compare`. Median of 3 interleaved rounds (`perMessageDeflate: false`, pure JS with `0` C++ addons) against `ws` v8.23.3 on Node.js `v26.15.0` (`darwin-arm64`):

| Workload | `wss` (`msgs/sec`) | `ws` (`msgs/sec`) | `wss` (`MB/s`) | `ws` (`MB/s`) | `wss` vs `ws` |
| --- | ---: | ---: | ---: | ---: | ---: |
| Echo `64 B` (UTF-8 JSON) | **1,038,869** | 1,032,587 | **63.4** | 63.0 | **1.01x** |
| Echo `64 B` (Binary, safe slice) | **1,250,229** | 1,185,834 | **76.3** | 72.4 | **1.05x** |
| Echo `64 B` (Binary, `zeroCopyBinary`) | **1,316,367** | 1,256,903 | **80.3** | 76.7 | **1.05x** |
| Echo `4 KiB` (Binary, safe slice) | 204,613 | **360,687** | 799.3 | **1,408.9** | `0.57x` |
| Echo `4 KiB` (Binary, `zeroCopyBinary`) | **294,172** | 267,192 | **1,149.1** | 1,043.7 | **1.10x** |
| Echo `64 KiB` (Binary, safe slice) | 33,293 | **34,550** | 2,080.8 | **2,159.3** | `0.96x` |
| Echo `64 KiB` (Binary, `zeroCopyBinary`) | 35,779 | **45,904** | 2,236.2 | **2,869.0** | `0.78x` |
| Broadcast `1 -> 200` (UTF-8 JSON) | **446,956** | 369,602 | **109.1** | 90.2 | **1.21x** |

### upgrading from v4 (`v4 -> v5`)
- **zero runtime dependencies**: `ws` has been replaced by a dedicated pure-JS RFC 6455 engine. `Server` (alias of `WebSocketServer`) now extends `EventEmitter` directly rather than `ws.WebSocketServer`, and TypeScript declarations (`index.d.ts`) have zero `'ws'` type imports.
- **payload types (`string` & `Uint8Array`)**: `'message'` events emit `(data, isBinary)` where text frames arrive as validated UTF-8 `string` (instead of `Buffer`) and binary frames arrive as `Uint8Array` (copied out of the 64 KiB read slab by default; opt into zero-copy `subarray` views with `{ zeroCopyBinary: true }`).
- **handshake options**: subprotocol selection uses `subprotocols` (`Array`, `Set`, or `(protocols, req) => chosen` where `protocols` is `string[]`) instead of `handleProtocols`, and origin checks use `verifyOrigin(origin, req)` instead of `verifyClient`.
- **no `perMessageDeflate`**: RFC 7692 compression is intentionally omitted; compress large application payloads explicitly if needed.
- **new capabilities**: `server.broadcast(data, { maxBufferedAmount })`, `preframeMessage(data)`, `[Symbol.dispose]()` support, `{ closeServer: false }` opt-out on `createServerFrom`, and `closeTimeoutMs` close-handshake enforcement.
