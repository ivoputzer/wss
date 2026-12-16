import { OP_TEXT } from '../src/frame.js'

export function buildClientFrame ({
  fin = true,
  rsv = 0,
  opcode = OP_TEXT,
  payload = new Uint8Array(0),
  mask = new Uint8Array([0x12, 0x34, 0x56, 0x78]),
  masked = true
}) {
  const len = payload.byteLength
  const hdrLen = len < 126 ? 2 : len < 65536 ? 4 : 10
  const out = new Uint8Array(hdrLen + (masked ? 4 : 0) + len)
  const dv = new DataView(out.buffer)
  out[0] = (fin ? 0x80 : 0x00) | ((rsv & 0x07) << 4) | (opcode & 0x0f)
  const mBit = masked ? 0x80 : 0x00
  if (len < 126) {
    out[1] = mBit | len
  } else if (len < 65536) {
    out[1] = mBit | 126
    dv.setUint16(2, len, false)
  } else {
    out[1] = mBit | 127
    dv.setBigUint64(2, BigInt(len), false)
  }
  let off = hdrLen
  if (masked) {
    out.set(mask, off)
    off += 4
    for (let i = 0; i < len; i++) {
      out[off + i] = payload[i] ^ mask[i & 3]
    }
  } else {
    out.set(payload, off)
  }
  return out
}
