import net from 'node:net'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createServer } from '../src/index.js'

function buildMaskedFrame (opcode, payload) {
  const mask = new Uint8Array([0x37, 0xfa, 0x21, 0x3d])
  const len = payload.byteLength
  const hdrLen = len < 126 ? 2 : len < 65536 ? 4 : 10
  const out = new Uint8Array(hdrLen + 4 + len)
  const dv = new DataView(out.buffer)
  out[0] = 0x80 | opcode
  if (len < 126) {
    out[1] = 0x80 | len
  } else if (len < 65536) {
    out[1] = 0x80 | 126
    dv.setUint16(2, len, false)
  } else {
    out[1] = 0x80 | 127
    dv.setBigUint64(2, BigInt(len), false)
  }
  out.set(mask, hdrLen)
  const base = hdrLen + 4
  for (let i = 0; i < len; i++) {
    out[base + i] = payload[i] ^ mask[i & 3]
  }
  return out
}

async function resolveOptionalWs () {
  try {
    const mod = await import('ws')
    const pkgPath = new URL('../node_modules/ws/package.json', import.meta.url)
    const version = fs.existsSync(pkgPath)
      ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version
      : 'installed'
    return { WebSocketServer: mod.WebSocketServer ?? mod.default?.WebSocketServer, version }
  } catch {}

  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir.endsWith(`${path.sep}node_modules${path.sep}.bin`)) continue
    const wsWrapper = path.resolve(dir, '..', 'ws', 'wrapper.mjs')
    const wsPkg = path.resolve(dir, '..', 'ws', 'package.json')
    if (fs.existsSync(wsWrapper)) {
      const mod = await import(pathToFileURL(wsWrapper).href)
      const version = fs.existsSync(wsPkg)
        ? JSON.parse(fs.readFileSync(wsPkg, 'utf8')).version
        : 'npx'
      return { WebSocketServer: mod.WebSocketServer, version }
    }
  }
  return null
}

async function openRawClient (port) {
  const sock = net.connect(port, '127.0.0.1')
  sock.setNoDelay(true)
  await new Promise((resolve, reject) => {
    sock.once('connect', resolve)
    sock.once('error', reject)
  })
  const key = crypto.randomBytes(16).toString('base64')
  sock.write(
    `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\n` +
    `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
  )
  const leftover = await new Promise((resolve, reject) => {
    let acc = new Uint8Array(0)
    const onData = (chunk) => {
      const u8 = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      const next = new Uint8Array(acc.byteLength + u8.byteLength)
      next.set(acc, 0)
      next.set(u8, acc.byteLength)
      acc = next
      const str = new TextDecoder('latin1').decode(acc)
      const idx = str.indexOf('\r\n\r\n')
      if (idx !== -1) {
        sock.off('data', onData)
        resolve(acc.subarray(idx + 4))
      }
    }
    sock.on('data', onData)
    sock.once('error', reject)
  })
  return { sock, leftover }
}

async function startBenchServer (engine, { mode, zeroCopyBinary = false, NpmWsServer }) {
  if (engine === 'wss') {
    const wss = createServer({ maxPayload: 10485760, zeroCopyBinary }, (ws) => {
      if (mode === 'echo') {
        ws.on('message', (data) => ws.send(data))
      }
    })
    await new Promise((resolve) => wss.listen(0, '127.0.0.1', resolve))
    return {
      port: wss.address().port,
      clients: () => wss.clients.size,
      broadcast: (data) => wss.broadcast(data),
      close: () => new Promise((resolve) => wss.close(resolve))
    }
  }

  const server = new NpmWsServer({
    host: '127.0.0.1',
    port: 0,
    maxPayload: 10485760,
    perMessageDeflate: false
  })
  await new Promise((resolve) => server.once('listening', resolve))
  if (mode === 'echo') {
    server.on('connection', (ws) => {
      ws.on('message', (data, isBinary) => {
        ws.send(isBinary ? data : data.toString('utf8'))
      })
    })
  }
  return {
    port: server.address().port,
    clients: () => server.clients.size,
    broadcast: (data) => {
      for (const client of server.clients) {
        if (client.readyState === 1) client.send(data)
      }
    },
    close: () => new Promise((resolve) => server.close(resolve))
  }
}

async function runEchoBench (engine, { label, opcode, payloadBytes, totalFrames, zeroCopyBinary = false, NpmWsServer }) {
  const srv = await startBenchServer(engine, { mode: 'echo', zeroCopyBinary, NpmWsServer })
  const payloadSize = payloadBytes.byteLength
  const singleFrame = buildMaskedFrame(opcode, payloadBytes)
  const serverFrameLen = (payloadSize < 126 ? 2 : payloadSize < 65536 ? 4 : 10) + payloadSize
  const expectedEchoBytes = totalFrames * serverFrameLen

  const batchCount = payloadSize <= 4096 ? 64 : 8
  const batchBuf = new Uint8Array(singleFrame.byteLength * batchCount)
  for (let i = 0; i < batchCount; i++) {
    batchBuf.set(singleFrame, i * singleFrame.byteLength)
  }

  const { sock, leftover } = await openRawClient(srv.port)
  const { promise: done, resolve } = Promise.withResolvers()

  let receivedBytes = leftover.byteLength
  sock.on('data', (chunk) => {
    receivedBytes += chunk.byteLength
    if (receivedBytes >= expectedEchoBytes) resolve()
  })

  let sentFrames = 0
  const pump = () => {
    while (sentFrames < totalFrames) {
      const rem = totalFrames - sentFrames
      const ok = rem >= batchCount
        ? sock.write(batchBuf)
        : sock.write(singleFrame)
      sentFrames += rem >= batchCount ? batchCount : 1
      if (!ok) {
        sock.once('drain', pump)
        return
      }
    }
  }

  const t0 = performance.now()
  pump()
  await done
  const elapsedSec = (performance.now() - t0) / 1000
  sock.destroy()
  await srv.close()

  return {
    label,
    frames: totalFrames,
    size: `${payloadSize} B`,
    ms: (elapsedSec * 1000).toFixed(1),
    msgsPerSec: totalFrames / elapsedSec,
    mbPerSec: (totalFrames * payloadSize) / (1024 * 1024) / elapsedSec
  }
}

async function runBroadcastBench (engine, { label, clientCount = 200, broadcasts = 2000, data, payloadSize, NpmWsServer }) {
  const srv = await startBenchServer(engine, { mode: 'broadcast', NpmWsServer })
  const serverFrameLen = (payloadSize < 126 ? 2 : 4) + payloadSize
  const expectedPerClient = broadcasts * serverFrameLen
  const clients = await Promise.all(
    Array.from({ length: clientCount }, () => openRawClient(srv.port))
  )

  while (srv.clients() < clientCount) {
    await new Promise((resolve) => setTimeout(resolve, 2))
  }

  const allReceived = Promise.all(
    clients.map(({ sock, leftover }) => new Promise((resolve) => {
      let bytes = leftover.byteLength
      if (bytes >= expectedPerClient) {
        resolve()
        return
      }
      sock.on('data', (chunk) => {
        bytes += chunk.byteLength
        if (bytes >= expectedPerClient) resolve()
      })
    }))
  )

  const t0 = performance.now()
  for (let i = 0; i < broadcasts; i++) {
    srv.broadcast(data)
    if ((i & 127) === 127) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
  await allReceived
  const elapsedSec = (performance.now() - t0) / 1000

  for (const { sock } of clients) sock.destroy()
  await srv.close()

  const totalDeliveries = clientCount * broadcasts
  return {
    label,
    frames: totalDeliveries,
    size: `${payloadSize} B`,
    ms: (elapsedSec * 1000).toFixed(1),
    msgsPerSec: totalDeliveries / elapsedSec,
    mbPerSec: (totalDeliveries * payloadSize) / (1024 * 1024) / elapsedSec
  }
}

function median (arr) {
  const sorted = [...arr].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

const enc = new TextEncoder()
// Exact 64-byte UTF-8 JSON payload
const json64Str = '{"op":"tick","sym":"BTC-USD","px":98420.50,"ts":17659020001234}' + ' '
const json64Bytes = enc.encode(json64Str.slice(0, 64))

// Exact 256-byte UTF-8 JSON payload
const json256Base = JSON.stringify({
  op: 'book',
  venue: 'codin.gg',
  symbol: 'ETH-EUR',
  bid: 3842.15,
  ask: 3842.45,
  seq: 9012831,
  note: 'zero-copy-preframed-utf8-json-broadcast-payload-benchmark-padding-0123456789abcdef'
})
const json256Str = json256Base.padEnd(256, ' ').slice(0, 256)
const json256Bytes = enc.encode(json256Str)

const workloads = [
  {
    label: 'Echo 64 B (UTF-8 JSON)',
    exec: (eng, NpmWsServer) => runEchoBench(eng, {
      label: 'Echo 64 B (UTF-8 JSON)',
      opcode: 0x01,
      payloadBytes: json64Bytes,
      totalFrames: 100_000,
      NpmWsServer
    })
  },
  {
    label: 'Echo 64 B (Binary)',
    exec: (eng, NpmWsServer) => runEchoBench(eng, {
      label: 'Echo 64 B (Binary)',
      opcode: 0x02,
      payloadBytes: new Uint8Array(64).fill(0x61),
      totalFrames: 100_000,
      zeroCopyBinary: false,
      NpmWsServer
    })
  },
  {
    label: 'Echo 64 B (Bin, zeroCopy)',
    exec: (eng, NpmWsServer) => runEchoBench(eng, {
      label: 'Echo 64 B (Bin, zeroCopy)',
      opcode: 0x02,
      payloadBytes: new Uint8Array(64).fill(0x61),
      totalFrames: 100_000,
      zeroCopyBinary: true,
      NpmWsServer
    })
  },
  {
    label: 'Echo 4 KiB (Binary)',
    exec: (eng, NpmWsServer) => runEchoBench(eng, {
      label: 'Echo 4 KiB (Binary)',
      opcode: 0x02,
      payloadBytes: new Uint8Array(4096).fill(0x62),
      totalFrames: 100_000,
      zeroCopyBinary: false,
      NpmWsServer
    })
  },
  {
    label: 'Echo 4 KiB (Bin, zeroCopy)',
    exec: (eng, NpmWsServer) => runEchoBench(eng, {
      label: 'Echo 4 KiB (Bin, zeroCopy)',
      opcode: 0x02,
      payloadBytes: new Uint8Array(4096).fill(0x62),
      totalFrames: 100_000,
      zeroCopyBinary: true,
      NpmWsServer
    })
  },
  {
    label: 'Echo 64 KiB (Binary)',
    exec: (eng, NpmWsServer) => runEchoBench(eng, {
      label: 'Echo 64 KiB (Binary)',
      opcode: 0x02,
      payloadBytes: new Uint8Array(65536).fill(0x63),
      totalFrames: 100_000,
      zeroCopyBinary: false,
      NpmWsServer
    })
  },
  {
    label: 'Echo 64 KiB (Bin, zeroCopy)',
    exec: (eng, NpmWsServer) => runEchoBench(eng, {
      label: 'Echo 64 KiB (Bin, zeroCopy)',
      opcode: 0x02,
      payloadBytes: new Uint8Array(65536).fill(0x63),
      totalFrames: 100_000,
      zeroCopyBinary: true,
      NpmWsServer
    })
  },
  {
    label: 'Broadcast 1->200 (JSON)',
    exec: (eng, NpmWsServer) => runBroadcastBench(eng, {
      label: 'Broadcast 1->200 (JSON)',
      clientCount: 200,
      broadcasts: 2000,
      data: json256Str,
      payloadSize: json256Bytes.byteLength,
      NpmWsServer
    })
  }
]

const pad = (s, n) => String(s).padStart(n)
const compareWs = process.argv.includes('--compare-ws')

if (!compareWs) {
  console.log(
    `\nwss v4.0.0 — RFC 6455 Throughput Benchmark (Node ${process.version}, ${process.platform}-${process.arch})\n`
  )
  console.log(
    `${'Workload'.padEnd(27)} | ${pad('Frames', 8)} | ${pad('Payload', 8)} | ` +
    `${pad('Time (ms)', 9)} | ${pad('msgs/sec', 12)} | ${pad('MB/s', 9)}`
  )
  console.log('-'.repeat(88))
  for (const w of workloads) {
    const r = await w.exec('wss')
    console.log(
      `${r.label.padEnd(27)} | ${pad(r.frames, 8)} | ${pad(r.size, 8)} | ` +
      `${pad(r.ms, 9)} | ${pad(Math.round(r.msgsPerSec).toLocaleString('en-US'), 12)} | ` +
      `${pad(r.mbPerSec.toFixed(2), 9)}`
    )
  }
  console.log('')
} else {
  const wsInfo = await resolveOptionalWs()
  if (!wsInfo?.WebSocketServer) {
    console.error('Could not resolve "ws". Run with: npx -p ws npm run bench:compare')
    process.exitCode = 1
  } else {
    const rounds = Number(process.env.BENCH_ROUNDS || 3)
    console.log(`\nHead-to-Head Benchmark: wss v4.0.0 vs npm ws v${wsInfo.version}`)
    console.log(
      `Runtime: Node ${process.version} (${process.platform}-${process.arch}), ` +
      `pure JS (0 C++ addons), median of ${rounds} interleaved round(s)\n`
    )
    console.log(
      `${'Workload'.padEnd(27)} | ${pad('wss (msgs/s)', 13)} | ${pad('ws (msgs/s)', 13)} | ` +
      `${pad('wss MB/s', 9)} | ${pad('ws MB/s', 9)} | ${pad('Speedup', 8)}`
    )
    console.log('-'.repeat(94))
    for (const w of workloads) {
      await w.exec('wss', wsInfo.WebSocketServer)
      await w.exec('ws', wsInfo.WebSocketServer)

      const wssRuns = []
      const wsRuns = []
      for (let r = 0; r < rounds; r++) {
        if ((r & 1) === 0) {
          wssRuns.push(await w.exec('wss', wsInfo.WebSocketServer))
          wsRuns.push(await w.exec('ws', wsInfo.WebSocketServer))
        } else {
          wsRuns.push(await w.exec('ws', wsInfo.WebSocketServer))
          wssRuns.push(await w.exec('wss', wsInfo.WebSocketServer))
        }
      }

      const wssMed = median(wssRuns.map((x) => x.msgsPerSec))
      const wsMed = median(wsRuns.map((x) => x.msgsPerSec))
      const wssMb = median(wssRuns.map((x) => x.mbPerSec))
      const wsMb = median(wsRuns.map((x) => x.mbPerSec))
      const ratio = wssMed / wsMed

      console.log(
        `${w.label.padEnd(27)} | ${pad(Math.round(wssMed).toLocaleString('en-US'), 13)} | ` +
        `${pad(Math.round(wsMed).toLocaleString('en-US'), 13)} | ` +
        `${pad(wssMb.toFixed(1), 9)} | ${pad(wsMb.toFixed(1), 9)} | ` +
        `${pad(`${ratio.toFixed(2)}x`, 8)}`
      )
    }
    console.log('')
  }
}
