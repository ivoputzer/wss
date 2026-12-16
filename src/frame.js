export const EMPTY = new Uint8Array(0)
const encoder = new TextEncoder()

export const PREFRAMED = Symbol.for('wss.preframed')

export const OP_CONTINUATION = 0x00
export const OP_TEXT = 0x01
export const OP_BINARY = 0x02
export const OP_CLOSE = 0x08
export const OP_PING = 0x09
export const OP_PONG = 0x0a

export function isValidCloseCode (code) {
  if (!Number.isInteger(code)) return false
  return (
    (code >= 1000 && code <= 1003) ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999)
  )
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

  const maskWord =
    mask4[lead] |
    (mask4[(lead + 1) & 3] << 8) |
    (mask4[(lead + 2) & 3] << 16) |
    (mask4[(lead + 3) & 3] << 24)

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
  if (data instanceof Uint8Array) {
    return { opcode, payload: data }
  }
  if (ArrayBuffer.isView(data)) {
    return {
      opcode,
      payload: new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    }
  }
  if (data instanceof ArrayBuffer) {
    return { opcode, payload: new Uint8Array(data) }
  }
  throw new TypeError('Unsupported WebSocket payload type')
}

export function encodeHeader (opcode, len, fin = true) {
  const b0 = (fin ? 0x80 : 0x00) | opcode
  if (len < 126) {
    const hdr = new Uint8Array(2)
    hdr[0] = b0
    hdr[1] = len
    return hdr
  }
  if (len < 65536) {
    const hdr = new Uint8Array(4)
    hdr[0] = b0
    hdr[1] = 126
    hdr[2] = (len >>> 8) & 0xff
    hdr[3] = len & 0xff
    return hdr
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
  #buf = EMPTY
  #offset = 0
  #maxPayload
  #fragOpcode = 0
  #fragBytes = 0

  constructor (maxPayload = 10485760) {
    this.#maxPayload = maxPayload
  }

  #fail (code) {
    this.#buf = EMPTY
    this.#offset = 0
    return code
  }

  push (chunk, onFrame) {
    const unread = this.#buf.byteLength - this.#offset
    if (unread === 0) {
      this.#buf = chunk
      this.#offset = 0
    } else {
      const merged = new Uint8Array(unread + chunk.byteLength)
      merged.set(this.#buf.subarray(this.#offset), 0)
      merged.set(chunk, unread)
      this.#buf = merged
      this.#offset = 0
    }

    const buf = this.#buf
    const total = buf.byteLength

    while (total - this.#offset >= 2) {
      const start = this.#offset
      const avail = total - start
      const b0 = buf[start]
      const b1 = buf[start + 1]

      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const len7 = b1 & 0x7f

      if ((b0 & 0x70) !== 0 || (b1 & 0x80) === 0) {
        return this.#fail(1002)
      }
      if ((opcode > OP_BINARY && opcode < OP_CLOSE) || opcode > OP_PONG) {
        return this.#fail(1002)
      }
      if (opcode >= OP_CLOSE && (!fin || len7 >= 126)) {
        return this.#fail(1002)
      }

      let payloadLen = len7
      let hdrLen = 2
      if (len7 === 126) {
        if (avail < 4) break
        payloadLen = (buf[start + 2] << 8) | buf[start + 3]
        hdrLen = 4
      } else if (len7 === 127) {
        if (avail < 10) break
        const dv = new DataView(buf.buffer, buf.byteOffset + start, 10)
        const hi = dv.getUint32(2, false)
        if (hi > 0x001fffff) return this.#fail(1002)
        payloadLen = hi * 0x100000000 + dv.getUint32(6, false)
        hdrLen = 10
      }

      if (opcode < OP_CLOSE) {
        if (opcode === OP_CONTINUATION) {
          if (this.#fragOpcode === 0) return this.#fail(1002)
          if (this.#fragBytes + payloadLen > this.#maxPayload) {
            return this.#fail(1009)
          }
        } else {
          if (this.#fragOpcode !== 0) return this.#fail(1002)
          if (payloadLen > this.#maxPayload) return this.#fail(1009)
        }
      }

      const frameLen = hdrLen + 4 + payloadLen
      if (avail < frameLen) break

      if (opcode < OP_CLOSE) {
        if (fin) {
          this.#fragOpcode = 0
          this.#fragBytes = 0
        } else {
          if (opcode !== OP_CONTINUATION) this.#fragOpcode = opcode
          this.#fragBytes += payloadLen
        }
      }

      const maskStart = start + hdrLen
      const payloadStart = maskStart + 4
      const mask4 = buf.subarray(maskStart, payloadStart)
      const payload = buf.subarray(payloadStart, payloadStart + payloadLen)
      unmaskInPlace(payload, mask4)

      this.#offset = start + frameLen
      if (onFrame(fin, opcode, payload) === false) {
        this.#buf = EMPTY
        this.#offset = 0
        return 0
      }
    }

    if (this.#offset === total) {
      this.#buf = EMPTY
      this.#offset = 0
    }
    return 0
  }
}
