# `wss` (v4.0.0)

Zero-dependency, pure ES2026 **RFC 6455** WebSocket server for Node.js (`>= 24.0.0`).

- **Zero runtime dependencies & zero `node:buffer` in `src/`** — pure `Uint8Array`, `Uint32Array`, `DataView`, `TextEncoder`, and fatal streaming `TextDecoder`.
- **$O(N)$ multi-chunk parser & endian-neutral 32-bit SWAR unmasking** — parses unstraddled frames in-place with zero allocations, queues straddled chunks in $O(N)$ without Slow-Loris reallocation bombs, and unmasks 4 bytes per iteration (`IS_LE` portable `Uint32Array` XOR).
- **Safe slab-pinning protection by default + `{ zeroCopyBinary: true }` opt-in** — slices incoming binary payloads out of 64 KiB TCP read slabs by default so retained messages never pin slabs or leak adjacent frames, with opt-in zero-copy `subarray` views for transient consumers.
- **Zero-copy `cork`/`uncork` large frames & backpressure-aware pre-framed broadcast** — frames above `1 KiB` coalesce header + payload via `socket.cork()`; `wss.broadcast(data, { maxBufferedAmount })` frames once and skips stalled peers exceeding `maxBufferedAmount`.
- **Adversarial & RFC 6455 hardened** — streaming `{ fatal: true }` UTF-8 validation (`1007` fast-fail on leading fragments), interleaved control frames mid-fragmentation, strict wire close-code validation (`1002`), pre-allocation `maxPayload` / 64-bit length guards (`1009`), subprotocol token/offer verification, handshake `EPIPE` guards, and automatic `closeTimeoutMs` teardown.

---

## Quick Start

```js
import { createServer } from 'wss'

using wss = createServer({ subprotocols: ['chat.v1'] }, (ws, req) => {
  ws.send(JSON.stringify({ type: 'welcome', url: req.url }))

  ws.on('message', (data, isBinary) => {
    if (!isBinary && data === '/ping-all') {
      wss.broadcast('announcement', { maxBufferedAmount: 65536 })
      return
    }
    ws.send(data)
  })
})

wss.listen(8080, '127.0.0.1')
```

### Attach to an Existing HTTP / HTTPS Server

```js
import https from 'node:https'
import { createServerFrom } from 'wss'

const httpsServer = https.createServer({ key, cert })
const wss = createServerFrom(httpsServer, { path: '/ws' }, (ws) => {
  ws.on('message', (msg) => ws.send(msg))
})

httpsServer.listen(8443)
```

### Manual Upgrade Routing (`noServer: true`)

```js
import http from 'node:http'
import { WebSocketServer } from 'wss'

const wss = new WebSocketServer({ noServer: true })
wss.on('connection', (ws, req) => ws.send(`hello ${req.url}`))

const server = http.createServer()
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

---

## Public API

### Exports (`src/index.js`)

- **`createServer([options][, connectionListener]) -> WebSocketServer`**
  Creates and owns an `https.Server` (when `key` & `cert` or `pfx` are provided) or `http.Server` otherwise.
- **`createServerFrom(httpOrHttpsServer[, options][, connectionListener]) -> WebSocketServer`**
  Attaches `'upgrade'` handling without closing the external server on `wss.close()` unless `{ closeServer: true }` is set.
- **`new WebSocketServer(options = {}, connectionListener)`**
  - Options:
    - `server = null` / `noServer = false` / `closeServer = false`
    - `path = null` — Exact pathname filter (normalizes query strings and absolute-form URIs; rejects mismatches with `404`).
    - `maxPayload = 10485760` — Max single-frame or cumulative fragmented payload bytes (`1009` fast-fail pre-allocation).
    - `subprotocols = null` — `Array`, `Set`, or `(requested, req) => chosen` selector (validated against offered RFC 6455 tokens).
    - `verifyOrigin = null` — `(origin, req) => boolean` (`403` on `false`).
    - `zeroCopyBinary = false` — Emit transient zero-copy `Uint8Array` views over read chunks instead of safe `.slice()` copies.
    - `closeTimeoutMs = 5000` — Force-terminates sockets that fail to complete a server-initiated close handshake in time (`0` disables; injectable `timers` supported for deterministic testing).
    - `backlog = 511`, `key`, `cert`, `pfx`, `passphrase`.
  - `wss.clients` — Read-only `Set<WebSocketConnection>` of active connections.
  - `wss.broadcast(data[, { maxBufferedAmount = Infinity, binary }]) -> number` — Frames `data` once and writes to every `OPEN` client with `ws.bufferedAmount <= maxBufferedAmount`.
  - `wss.handleUpgrade(req, socket, head, callback)` — Performs RFC 6455 HTTP/1.1 upgrade and forwards pipelined `head` bytes.
  - `wss.listen(...args)` (returns `this`), `wss.address()`, `wss.close([cb])`, `wss[Symbol.dispose]()`.
- **`WebSocketConnection`** (`CONNECTING = 0`, `OPEN = 1`, `CLOSING = 2`, `CLOSED = 3`)
  - Properties: `readyState`, `protocol`, `bufferedAmount`, `remoteAddress`.
  - Methods: `ws.send(data[, options][, cb])`, `ws.ping([data][, cb])`, `ws.pong([data][, cb])`, `ws.close([code = 1000][, reason = ''])`, `ws.terminate()`, `ws[Symbol.dispose]()`.
  - Events: `'message'` `(data, isBinary)`, `'ping'` `(Uint8Array)`, `'pong'` `(Uint8Array)`, `'close'` `(code, reason)`, `'error'` `(Error)`, `'drain'`.
- **`preframeMessage(data[, options]) -> Uint8Array`**
  Pre-encodes an unmasked server frame once for repeated `ws.send(framed)` or `wss.broadcast(framed)` fan-out.

---

## Benchmarks

Measured via `npm run bench` ([bench/throughput.js](file:///Users/ivoputzer/github/codin-gg-wss/bench/throughput.js)) over live loopback TCP sockets on Node.js `v26.15.0` (`darwin-arm64`):

| Workload | Frames | Payload | Time (ms) | Throughput (`msgs/sec`) | Bandwidth (`MB/s`) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Echo `64 B` (UTF-8 JSON) | 100,000 | `64 B` | `104.3` | **958,703** | `58.51` |
| Echo `64 B` (Binary, safe slice) | 100,000 | `64 B` | `80.0` | **1,250,550** | `76.33` |
| Echo `64 B` (Binary, `zeroCopyBinary`) | 100,000 | `64 B` | `72.3` | **1,382,715** | `84.39` |
| Echo `4 KiB` (Binary, safe slice) | 100,000 | `4,096 B` | `459.5` | **217,629** | `850.11` |
| Echo `64 KiB` (Binary, safe slice) | 100,000 | `65,536 B` | `3,505.4` | **28,527** | **1,782.94** |
| Broadcast `1 -> 200` (UTF-8 JSON) | 400,000 | `256 B` | `887.3` | **450,815** | `110.06` |

### Head-to-Head vs `ws` (`node bench/throughput.js --compare-ws`)

Median of 3 interleaved rounds (`perMessageDeflate: false`, pure JS with `0` C++ addons) against `ws` v8.23.3 on Node.js `v26.15.0` (`darwin-arm64`):

| Workload | `wss` (`msgs/sec`) | `ws` (`msgs/sec`) | `wss` (`MB/s`) | `ws` (`MB/s`) | `wss` vs `ws` |
| --- | ---: | ---: | ---: | ---: | ---: |
| Echo `64 B` (UTF-8 JSON) | **990,017** | 934,955 | **60.4** | 57.1 | **1.06x** |
| Echo `64 B` (Binary, safe slice) | **1,236,253** | 1,233,088 | **75.5** | 75.3 | **1.00x** |
| Echo `64 B` (Binary, `zeroCopyBinary`) | **1,326,276** | 1,224,460 | **80.9** | 74.7 | **1.08x** |
| Echo `4 KiB` (Binary, safe slice) | 203,091 | **256,878** | 793.3 | **1,003.4** | `0.79x` |
| Echo `64 KiB` (Binary, safe slice) | 27,155 | **34,097** | 1,697.2 | **2,131.1** | `0.80x` |
| Broadcast `1 -> 200` (UTF-8 JSON) | **431,821** | 361,541 | **105.4** | 88.3 | **1.19x** |

---

## Quality Gates

```sh
npm run lint           # neostandard (ES2026)
npm test               # 100% line, 100% branch, and 100% function coverage (< 100ms, 0ms fake timers)
npm run fuzz           # yieldx parallel SWAR & RFC 6455 wire fuzzers
npm run test:dod       # Node WebSocket + Raw TCP Torture + TLS + Headless Chromium
npm run bench          # Live TCP echo & 1-to-200 JSON broadcast throughput benchmark
npm run bench:compare  # Interleaved head-to-head benchmark: wss vs npm ws (--compare-ws)
```

## License

[MIT](./LICENSE) — Copyright (c) 2026 Ivo von Putzer Reibegg
