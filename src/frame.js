export const EMPTY = new Uint8Array(0)
const encoder = new TextEncoder()

export const PREFRAMED = Symbol.for('wss.preframed')
export const IS_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1

export const OP_CONTINUATION = 0x00
export const OP_TEXT = 0x01
export const OP_BINARY = 0x02
export const OP_CLOSE = 0x08
export const OP_PING = 0x09
export const OP_PONG = 0x0a

export function isValidCloseCode (code) {
  return Number.isInteger(code) && (
    (code >= 1000 && code <= 1003) ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999)
  )
}

export function buildMaskWord (m, lead, isLe = IS_LE) {
  return isLe
    ? (m[lead] | (m[(lead + 1) & 3] << 8) | (m[(lead + 2) & 3] << 16) | (m[(lead + 3) & 3] << 24))
    : ((m[lead] << 24) | (m[(lead + 1) & 3] << 16) | (m[(lead + 2) & 3] << 8) | m[(lead + 3) & 3])
}

export function unmaskInPlace (payload, mask4) {
  const len = payload.byteLength
  if (len < 8) {
    for (let i = 0; i < len; i++) {
      payload[i] ^= mask4[i & 3]
    }
    return payload
  }

  const base = payload.byteOffset
  const lead = (4 - (base & 3)) & 3
  let i = 0
  for (; i < lead; i++) {
    payload[i] ^= mask4[i & 3]
  }

  const maskWord = buildMaskWord(mask4, lead)
  const wordCount = (len - lead) >>> 2
  const u32 = new Uint32Array(payload.buffer, base + lead, wordCount)
  for (let w = 0; w < wordCount; w++) {
    u32[w] ^= maskWord
  }

  i += wordCount << 2
  for (; i < len; i++) {
    payload[i] ^= mask4[i & 3]
  }
  return payload
}

export function normalizePayload (data, options) {
  if (typeof data === 'string') {
    const opcode = options?.binary === true ? OP_BINARY : OP_TEXT
    return { opcode, payload: encoder.encode(data) }
  }
  const opcode = options?.binary === false ? OP_TEXT : OP_BINARY
  if (data instanceof Uint8Array) return { opcode, payload: data }
  if (ArrayBuffer.isView(data)) {
    return { opcode, payload: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) }
  }
  if (data instanceof ArrayBuffer) return { opcode, payload: new Uint8Array(data) }
  throw new TypeError('Unsupported WebSocket payload type')
}

export function encodeHeader (opcode, len, fin = true) {
  const b0 = (fin ? 0x80 : 0x00) | opcode
  if (len < 126) return new Uint8Array([b0, len])
  if (len < 65536) {
    return new Uint8Array([b0, 126, (len >>> 8) & 0xff, len & 0xff])
  }
  const hdr = new Uint8Array(10)
  const dv = new DataView(hdr.buffer)
  hdr[0] = b0
  hdr[1] = 127
  dv.setUint32(2, Math.floor(len / 0x100000000), false)
  dv.setUint32(6, len >>> 0, false)
  return hdr
}

export function encodeFrame (opcode, payload = EMPTY, fin = true) {
  const hdr = encodeHeader(opcode, payload.byteLength, fin)
  if (payload.byteLength === 0) return hdr
  const out = new Uint8Array(hdr.byteLength + payload.byteLength)
  out.set(hdr, 0)
  out.set(payload, hdr.byteLength)
  return out
}

export function encodeCloseFrame (code, reasonBytes = EMPTY) {
  const body = new Uint8Array(2 + reasonBytes.byteLength)
  body[0] = (code >>> 8) & 0xff
  body[1] = code & 0xff
  if (reasonBytes.byteLength > 0) body.set(reasonBytes, 2)
  return encodeFrame(OP_CLOSE, body)
}

export function preframeMessage (data, options) {
  const { opcode, payload } = normalizePayload(data, options)
  const framed = encodeFrame(opcode, payload, options?.fin !== false)
  framed[PREFRAMED] = true
  return framed
}

export class FrameParser {
  #chunks = []
  #headOffset = 0
  #buffered = 0
  #hdr = new Uint8Array(10)
  #maxPayload
  #fragOpcode = 0
  #fragBytes = 0
  #fin = false
  #opcode = 0
  #hdrLen = 0
  #payloadLen = 0

  constructor (maxPayload = 10485760) {
    this.#maxPayload = maxPayload
  }

  #reset (code) {
    this.#chunks.length = 0
    this.#headOffset = 0
    this.#buffered = 0
    return code
  }

  #advance (n) {
    this.#buffered -= n
    this.#headOffset += n
    if (this.#headOffset === this.#chunks[0].byteLength) {
      this.#chunks.shift()
      this.#headOffset = 0
    }
  }

  #inspectHeader (buf, start, avail) {
    const b0 = buf[start]
    const b1 = buf[start + 1]
    const fin = (b0 & 0x80) !== 0
    const opcode = b0 & 0x0f
    const len7 = b1 & 0x7f

    if ((b0 & 0x70) !== 0 || (b1 & 0x80) === 0) return 1002
    if ((opcode > OP_BINARY && opcode < OP_CLOSE) || opcode > OP_PONG) return 1002
    if (opcode >= OP_CLOSE && (!fin || len7 >= 126)) return 1002

    let payloadLen = len7
    let hdrLen = 2
    if (len7 === 126) {
      if (avail < 4) return -1
      payloadLen = (buf[start + 2] << 8) | buf[start + 3]
      hdrLen = 4
    } else if (len7 === 127) {
      if (avail < 10) return -1
      const dv = new DataView(buf.buffer, buf.byteOffset + start, 10)
      const hi = dv.getUint32(2, false)
      if (hi > 0x001fffff) return 1002
      payloadLen = hi * 0x100000000 + dv.getUint32(6, false)
      hdrLen = 10
    }

    if (opcode < OP_CLOSE) {
      if (opcode === OP_CONTINUATION) {
        if (this.#fragOpcode === 0) return 1002
        if (this.#fragBytes + payloadLen > this.#maxPayload) return 1009
      } else {
        if (this.#fragOpcode !== 0) return 1002
        if (payloadLen > this.#maxPayload) return 1009
      }
    }

    this.#fin = fin
    this.#opcode = opcode
    this.#hdrLen = hdrLen
    this.#payloadLen = payloadLen
    return 0
  }

  #peekHeader (count) {
    let copied = 0
    let idx = 0
    let off = this.#headOffset
    while (copied < count) {
      const c = this.#chunks[idx++]
      const take = Math.min(count - copied, c.byteLength - off)
      this.#hdr.set(c.subarray(off, off + take), copied)
      copied += take
      off = 0
    }
  }

  #consume (len, copy) {
    if (len === 0) return EMPTY
    const out = copy ? new Uint8Array(len) : null
    let done = 0
    while (done < len) {
      const cur = this.#chunks[0]
      const take = Math.min(len - done, cur.byteLength - this.#headOffset)
      if (copy) out.set(cur.subarray(this.#headOffset, this.#headOffset + take), done)
      done += take
      this.#advance(take)
    }
    return out
  }

  push (chunk, onFrame) {
    if (chunk.byteLength === 0) return 0
    this.#chunks.push(chunk)
    this.#buffered += chunk.byteLength

    while (this.#buffered >= 2) {
      const first = this.#chunks[0]
      const firstAvail = first.byteLength - this.#headOffset
      const peekLen = Math.min(10, this.#buffered)
      let hdrBuf = first
      let hdrOff = this.#headOffset
      if (firstAvail < peekLen) {
        this.#peekHeader(peekLen)
        hdrBuf = this.#hdr
        hdrOff = 0
      }

      const status = this.#inspectHeader(hdrBuf, hdrOff, peekLen)
      if (status > 0) return this.#reset(status)
      if (status < 0) break

      const frameLen = this.#hdrLen + 4 + this.#payloadLen
      if (this.#buffered < frameLen) break

      if (this.#opcode < OP_CLOSE) {
        if (this.#fin) {
          this.#fragOpcode = 0
          this.#fragBytes = 0
        } else {
          if (this.#opcode !== OP_CONTINUATION) this.#fragOpcode = this.#opcode
          this.#fragBytes += this.#payloadLen
        }
      }

      let payload
      if (firstAvail >= frameLen) {
        const maskStart = this.#headOffset + this.#hdrLen
        const payStart = maskStart + 4
        payload = first.subarray(payStart, payStart + this.#payloadLen)
        unmaskInPlace(payload, first.subarray(maskStart, payStart))
        this.#advance(frameLen)
      } else {
        this.#consume(this.#hdrLen, false)
        const mask4 = this.#consume(4, true)
        payload = this.#consume(this.#payloadLen, true)
        unmaskInPlace(payload, mask4)
      }

      if (onFrame(this.#fin, this.#opcode, payload) === false) return this.#reset(0)
    }
    return 0
  }
}
