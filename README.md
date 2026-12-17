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

## Scope & Non-Goals

- **Server-only RFC 6455 engine:** `wss` implements the server side of RFC 6455 exclusively. Pair it with Node.js's built-in global `WebSocket` client (`node >= 22.4` / `>= 24`) rather than pulling in a userland client implementation.
- **No `permessage-deflate` (RFC 7692):** Compression extensions are intentionally omitted to eliminate per-connection `zlib` context memory overhead (~300 KiB per socket), CPU serialization bottlenecks, and zip/decompression-bomb DoS attack surface. If payload compression is needed, compress application payloads explicitly (e.g. `zstd` / `brotli`) with bounded output budgets.
- **Pure ES2026 safety & ergonomics, not C++ kernel bypass:** `wss` targets zero-dependency auditability, strict RFC 6455 security invariants, and zero native build toolchains—not C++/addon engines like `uWebSockets.js`.

---

## Benchmarks

Measured via `npm run bench` ([bench/throughput.js](./bench/throughput.js)) over live loopback TCP sockets on Node.js `v26.15.0` (`darwin-arm64`):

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

### Safe Slab Slicing (`zeroCopyBinary: false`) vs Transient Views (`zeroCopyBinary: true`)

- **Default (`zeroCopyBinary: false`):** Unfragmented binary payloads are copied out of libuv's 64 KiB TCP read slab via `payload.slice()`. Retaining a small binary message in an application cache or queue never pins an entire 64 KiB slab in RAM or exposes adjacent pipelined frames through `data.buffer`.
- **Opt-in (`zeroCopyBinary: true`):** Emits a transient `Uint8Array.prototype.subarray` view directly over the incoming TCP chunk (matching `ws`'s default slab-slice semantics). Use this when your `'message'` handler decodes or forwards bytes synchronously without storing `data` or inspecting `data.buffer`. Note that `64 KiB` frames (`65,550 B` on the wire with header and mask) always straddle two 64 KiB TCP read chunks and therefore allocate one contiguous `Uint8Array` during assembly in either mode.

### Head-to-Head vs `ws` (`npx -p ws npm run bench:compare`)

`ws` is not installed as a dependency; run the head-to-head comparison on demand via `npx -p ws npm run bench:compare`. Median of 3 interleaved rounds (`perMessageDeflate: false`, pure JS with `0` C++ addons) against `ws` v8.23.3 on Node.js `v26.15.0` (`darwin-arm64`):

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

---

## Quality Gates

```sh
npm run lint                   # neostandard (ES2026)
npm test                       # 100% line, 100% branch, and 100% function coverage (< 100ms, 0ms fake timers)
npm run fuzz                   # yieldx parallel SWAR & RFC 6455 wire fuzzers
npm run test:dod               # Node WebSocket + Raw TCP Torture + TLS + Headless Chromium
npm run bench                  # Live TCP echo & 1-to-200 JSON broadcast throughput benchmark
npx -p ws npm run bench:compare # Interleaved head-to-head benchmark: wss vs npm ws (--compare-ws)
```

## License

[MIT](./LICENSE) — Copyright (c) 2026 Ivo von Putzer Reibegg
