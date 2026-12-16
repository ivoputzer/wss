import assert from 'node:assert/strict'
import { fuzz, test } from 'yieldx'
import { unmaskInPlace } from '../src/frame.js'

function createPrng (seed) {
  let s = seed >>> 0
  return () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return s >>> 0
  }
}

export default function * swarFuzzSuite () {
  yield test`exhaustive SWAR unmask alignment matrix (offsets 0..15, lengths 0..260, canary guards)`(() => {
    const rng = createPrng(0xc0d1a66)
    for (let payloadPad = 0; payloadPad < 16; payloadPad++) {
      const maskBacking = new Uint8Array(16)
      for (let k = 0; k < 16; k++) maskBacking[k] = rng() & 0xff
      const maskOff = payloadPad & 7
      const mask = maskBacking.subarray(maskOff, maskOff + 4)

      for (let len = 0; len <= 260; len++) {
        const total = payloadPad + len + 16
        const slab = new Uint8Array(total)
        slab.fill(0xee)

        const view = slab.subarray(payloadPad, payloadPad + len)
        const expected = new Uint8Array(len)
        for (let i = 0; i < len; i++) {
          const plain = rng() & 0xff
          expected[i] = plain
          view[i] = plain ^ mask[i & 3]
        }

        unmaskInPlace(view, mask)

        // Verify exact payload bytes
        assert.deepEqual(view, expected)
        // Verify leading & trailing canary guard bytes were never touched by 32-bit word writes
        for (let g = 0; g < payloadPad; g++) assert.equal(slab[g], 0xee)
        for (let g = payloadPad + len; g < total; g++) assert.equal(slab[g], 0xee)
      }
    }
  })

  const seeds = Array.from({ length: 8 }, (_, idx) => 0x9e3779b9 + idx * 7919)
  yield * fuzz(
    seeds,
    (seed) => `randomized large SWAR frames (500 random slices up to 8 KiB, seed=0x${(seed >>> 0).toString(16)})`,
    (seed) => {
      const rng = createPrng(seed)
      for (let iter = 0; iter < 500; iter++) {
        const pad = rng() & 31
        const len = rng() & 8191
        const slab = new Uint8Array(pad + len + 16)
        slab.fill(0x5c)
        const mask = new Uint8Array([rng() & 0xff, rng() & 0xff, rng() & 0xff, rng() & 0xff])
        const view = slab.subarray(pad, pad + len)
        const ref = new Uint8Array(len)
        for (let i = 0; i < len; i++) {
          const b = rng() & 0xff
          view[i] = b
          ref[i] = b ^ mask[i & 3]
        }
        unmaskInPlace(view, mask)
        assert.deepEqual(view, ref)
        for (let g = 0; g < pad; g++) assert.equal(slab[g], 0x5c)
        for (let g = pad + len; g < slab.length; g++) assert.equal(slab[g], 0x5c)
      }
    }
  )
}
