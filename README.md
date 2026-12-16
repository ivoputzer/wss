# `wss` (v4.0.0)

Zero-dependency, pure ES2026 **RFC 6455** WebSocket server for Node.js (`>= 24.0.0`).

- **Zero runtime dependencies & zero `node:buffer` in `src/`** — pure `Uint8Array`, `Uint32Array`, `DataView`, `TextEncoder`, and fatal streaming `TextDecoder`.
- **Zero-copy cursor parser & 32-bit SWAR unmasking** — unmasks client frames in-place 4 bytes per iteration (`Uint32Array` word-aligned XOR) directly over libuv `ArrayBuffer` slabs without copying payloads.
- **Zero-copy `cork`/`uncork` large frames & pre-framed broadcast** — frames above `1 KiB` coalesce header + payload via `socket.cork()` without allocating a combined buffer; `wss.broadcast()` frames once and writes the shared `Uint8Array` to all `OPEN` clients.
- **Strict RFC 6455 compliance** — streaming `{ fatal: true }` UTF-8 validation (`1007` fast-fail on the first invalid fragment), interleaved control frames (`Ping` / `Pong` / `Close`) mid-fragmentation, strict wire close-code checks (`1002`), and pre-allocation `maxPayload` / 64-bit length guards (`1009`).
- **Modern ES2026 ergonomics** — real `#private` encapsulation, `[Symbol.dispose]()` (`using wss = createServer(...)`), `Promise.withResolvers()`, and ES2025 Iterator Helpers.

---

## Quick Start

```js
import { createServer } from 'wss'

using wss = createServer({ subprotocols: ['chat.v1'] }, (ws, req) => {
  ws.send(`connected:${req.url}`)

  ws.on('message', (data, isBinary) => {
    if (!isBinary && data === '/ping-all') {
      wss.broadcast('announcement')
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
  - Options: `{ server = null, noServer = false, path = null, maxPayload = 10485760, subprotocols = null, verifyOrigin = null, backlog = 511, closeServer = false, key, cert, pfx, passphrase }`.
  - `wss.clients` — Read-only `Set<WebSocketConnection>` of active connections.
  - `wss.broadcast(data[, options]) -> number` — Encodes and frames `data` once and writes to every `OPEN` client.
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

Measured via `npm run bench` (`bench/throughput.js`) over live loopback TCP sockets on Node.js `v26.15.0` (`darwin-arm64`):

| Workload | Frames | Payload | Time (ms) | Throughput (`msgs/sec`) | Bandwidth (`MB/s`) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Echo `64 B` | 100,000 | `64 B` | `87.1` | **1,148,462** | `70.10` |
| Echo `4 KiB` | 100,000 | `4,096 B` | `462.2` | **216,372** | `845.20` |
| Echo `64 KiB` | 100,000 | `65,536 B` | `2,527.2` | **39,570** | **2,473.13** |
| Broadcast `1 -> 200` | 400,000 | `256 B` | `869.2` | **460,212** | `112.36` |

### Head-to-Head vs `ws` (`npm run bench:compare`)

Median of 3 interleaved rounds (`perMessageDeflate: false`, pure JS with `0` C++ addons) against `ws` v8.23.3 on Node.js `v26.15.0` (`darwin-arm64`):

| Workload | `wss` (`msgs/sec`) | `ws` (`msgs/sec`) | `wss` (`MB/s`) | `ws` (`MB/s`) | `wss` vs `ws` |
| --- | ---: | ---: | ---: | ---: | ---: |
| Echo `64 B` (Binary) | **1,389,685** | 1,179,164 | **84.8** | 72.0 | **1.18x** |
| Echo `~64 B` (UTF-8 String) | **908,280** | 819,541 | **55.4** | 50.0 | **1.11x** |
| Echo `4 KiB` (Binary) | **392,170** | 213,688 | **1,531.9** | 834.7 | **1.84x** |
| Echo `64 KiB` (Binary) | 32,982 | **39,060** | 2,061.4 | **2,441.3** | `0.84x` |
| Broadcast `1 -> 200` (UTF-8) | **348,788** | 292,201 | **89.8** | 75.2 | **1.19x** |
| Broadcast `1 -> 200` (Binary) | **435,717** | 388,601 | **106.4** | 94.9 | **1.12x** |

---

## Quality Gates

```sh
npm run lint      # neostandard (ES2026)
npm test          # 100% line, 100% branch, and 100% function coverage (< 100ms)
npm run fuzz      # yieldx parallel SWAR & RFC 6455 wire fuzzers
npm run test:dod  # Node WebSocket + Raw TCP Torture + TLS + Headless Chromium
npm run bench          # Live TCP echo & 1-to-200 broadcast throughput benchmark
npm run bench:compare  # Interleaved head-to-head benchmark: wss vs npm ws
```

## License

MIT
