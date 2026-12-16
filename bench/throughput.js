import net from 'node:net'
import crypto from 'node:crypto'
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

async function runEchoBench (label, payloadSize, totalFrames) {
  using wss = createServer((ws) => {
    ws.on('message', (data) => ws.send(data))
  })
  await new Promise((resolve) => wss.listen(0, '127.0.0.1', resolve))
  const { port } = wss.address()

  const payload = new Uint8Array(payloadSize).fill(0x61)
  const singleFrame = buildMaskedFrame(0x02, payload)
  const serverFrameLen = (payloadSize < 126 ? 2 : payloadSize < 65536 ? 4 : 10) + payloadSize
  const expectedEchoBytes = totalFrames * serverFrameLen

  const batchCount = payloadSize <= 4096 ? 64 : 8
  const batchBuf = new Uint8Array(singleFrame.byteLength * batchCount)
  for (let i = 0; i < batchCount; i++) {
    batchBuf.set(singleFrame, i * singleFrame.byteLength)
  }

  const { sock, leftover } = await openRawClient(port)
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

  const msgsPerSec = Math.round(totalFrames / elapsedSec)
  const mbPerSec = ((totalFrames * payloadSize) / (1024 * 1024) / elapsedSec).toFixed(2)
  return {
    label,
    frames: totalFrames,
    size: `${payloadSize} B`,
    ms: (elapsedSec * 1000).toFixed(1),
    msgsPerSec,
    mbPerSec
  }
}

async function runBroadcastBench (clientCount = 200, broadcasts = 2000, payloadSize = 256) {
  using wss = createServer()
  await new Promise((resolve) => wss.listen(0, '127.0.0.1', resolve))
  const { port } = wss.address()

  const serverFrameLen = (payloadSize < 126 ? 2 : 4) + payloadSize
  const expectedPerClient = broadcasts * serverFrameLen
  const clients = await Promise.all(
    Array.from({ length: clientCount }, () => openRawClient(port))
  )

  // Wait until server registers all 200 upgraded connections
  while (wss.clients.size < clientCount) {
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

  const payload = new Uint8Array(payloadSize).fill(0x7a)
  const t0 = performance.now()
  for (let i = 0; i < broadcasts; i++) {
    wss.broadcast(payload)
    if ((i & 127) === 127) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
  await allReceived
  const elapsedSec = (performance.now() - t0) / 1000

  for (const { sock } of clients) sock.destroy()

  const totalDeliveries = clientCount * broadcasts
  const msgsPerSec = Math.round(totalDeliveries / elapsedSec)
  const mbPerSec = ((totalDeliveries * payloadSize) / (1024 * 1024) / elapsedSec).toFixed(2)
  return {
    label: `Broadcast 1->${clientCount}`,
    frames: totalDeliveries,
    size: `${payloadSize} B`,
    ms: (elapsedSec * 1000).toFixed(1),
    msgsPerSec,
    mbPerSec
  }
}

console.log(`\nwss v4.0.0 — RFC 6455 Throughput Benchmark (Node ${process.version}, ${process.platform}-${process.arch})\n`)

const results = [
  await runEchoBench('Echo 64 B', 64, 100_000),
  await runEchoBench('Echo 4 KiB', 4096, 100_000),
  await runEchoBench('Echo 64 KiB', 65536, 100_000),
  await runBroadcastBench(200, 2000, 256)
]

const pad = (s, n) => String(s).padStart(n)
console.log(
  `${'Workload'.padEnd(18)} | ${pad('Frames', 9)} | ${pad('Payload', 8)} | ` +
  `${pad('Time (ms)', 10)} | ${pad('msgs/sec', 12)} | ${pad('MB/s', 10)}`
)
console.log('-'.repeat(82))
for (const r of results) {
  console.log(
    `${r.label.padEnd(18)} | ${pad(r.frames, 9)} | ${pad(r.size, 8)} | ` +
    `${pad(r.ms, 10)} | ${pad(r.msgsPerSec.toLocaleString('en-US'), 12)} | ${pad(r.mbPerSec, 10)}`
  )
}
console.log('')
