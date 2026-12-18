import { EventEmitter } from 'node:events'
import {
  EMPTY, FrameParser, OP_BINARY, OP_CLOSE, OP_CONTINUATION, OP_PING, OP_PONG,
  OP_TEXT, PREFRAMED, encodeCloseFrame, encodeFrame, encodeHeader,
  isValidCloseCode, normalizePayload
} from './frame.js'

const reasonEncoder = new TextEncoder()
const reasonDecoder = new TextDecoder('utf-8', { fatal: true })

const DEFAULT_TIMERS = {
  setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
  clearTimeout: (id) => clearTimeout(id)
}

export class WebSocketConnection extends EventEmitter {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  CONNECTING = 0
  OPEN = 1
  CLOSING = 2
  CLOSED = 3

  #socket
  #parser
  #protocol
  #zeroCopyBinary
  #closeTimeoutMs
  #timers
  #closeTimer = null
  #readyState = 1
  #closeCode = 1006
  #closeReason = ''
  #closeSent = false
  #failed = false
  #fragMode = 0
  #textDecoder = new TextDecoder('utf-8', { fatal: true })
  #textParts = ''
  #binParts = []
  #binTotal = 0

  constructor (socket, {
    maxPayload = 10485760, protocol = '', zeroCopyBinary = false,
    closeTimeoutMs = 5000, timers = DEFAULT_TIMERS
  } = {}) {
    super()
    this.#socket = socket
    this.#protocol = protocol
    this.#zeroCopyBinary = Boolean(zeroCopyBinary)
    this.#closeTimeoutMs = closeTimeoutMs
    this.#timers = timers
    this.#parser = new FrameParser(maxPayload)

    socket.on('data', (chunk) => this.#onData(chunk))
    socket.on('drain', () => this.emit('drain'))
    socket.on('end', () => socket.destroy())
    socket.on('error', (err) => {
      if (this.listenerCount('error') > 0) this.emit('error', err)
      this.terminate()
    })
    socket.once('close', () => {
      this.#clearCloseTimer()
      this.#readyState = 3
      this.#textParts = ''
      this.#binParts.length = 0
      this.#binTotal = 0
      this.emit('close', this.#closeCode, this.#closeReason)
    })
  }

  get readyState () { return this.#readyState }
  get protocol () { return this.#protocol }
  get bufferedAmount () { return this.#socket.writableLength }
  get remoteAddress () { return this.#socket.remoteAddress }

  #clearCloseTimer () {
    if (this.#closeTimer !== null) {
      this.#timers.clearTimeout(this.#closeTimer)
      this.#closeTimer = null
    }
  }

  feedHead (head) {
    if (head && head.byteLength > 0) {
      this.#onData(head)
    }
  }

  #onData (chunk) {
    if (this.#failed || this.#readyState === 3) return
    const view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    const errCode = this.#parser.push(view, this.#handleFrame)
    if (errCode !== 0) this.#failConnection(errCode)
  }

  #failConnection (code) {
    this.#failed = true
    this.#closeCode = code
    this.#closeReason = ''
    if (code === 1009 && this.listenerCount('error') > 0) {
      const err = new RangeError('Max payload size exceeded')
      err.code = 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'
      this.emit('error', err)
    }
    if (!this.#closeSent) {
      this.#closeSent = true
      this.#readyState = 2
      this.#socket.end(encodeCloseFrame(code))
    } else {
      this.terminate()
    }
    return false
  }

  #handleCloseFrame (payload) {
    const len = payload.byteLength
    if (len === 1) return this.#failConnection(1002)
    let code = 1005
    let reason = ''
    if (len >= 2) {
      code = (payload[0] << 8) | payload[1]
      if (!isValidCloseCode(code)) return this.#failConnection(1002)
      if (len > 2) {
        try {
          reason = reasonDecoder.decode(payload.subarray(2))
        } catch {
          return this.#failConnection(1007)
        }
      }
    }
    this.#closeCode = code
    this.#closeReason = reason
    if (!this.#closeSent) {
      this.#closeSent = true
      this.#readyState = 2
      this.#socket.end(encodeFrame(OP_CLOSE, payload))
    } else {
      this.#socket.destroy()
    }
    return false
  }

  #handleFrame = (fin, opcode, payload) => {
    if (opcode >= OP_CLOSE) {
      if (opcode === OP_PING) {
        const copy = payload.slice()
        if (this.#readyState === 1) this.pong(copy)
        this.emit('ping', copy)
        return true
      }
      if (opcode === OP_PONG) {
        this.emit('pong', payload.slice())
        return true
      }
      return this.#handleCloseFrame(payload)
    }
    if (this.#closeSent) return true

    const mode = opcode === OP_CONTINUATION ? this.#fragMode : opcode
    if (mode === OP_TEXT) {
      if (!fin) this.#fragMode = OP_TEXT
      let part
      try {
        part = this.#textDecoder.decode(payload, { stream: !fin })
      } catch {
        return this.#failConnection(1007)
      }
      if (fin) {
        const msg = this.#textParts === '' ? part : this.#textParts + part
        this.#textParts = ''
        this.#fragMode = 0
        this.emit('message', msg, false)
      } else {
        this.#textParts += part
      }
      return true
    }

    if (fin && this.#fragMode === 0) {
      this.emit('message', this.#zeroCopyBinary ? payload : payload.slice(), true)
      return true
    }
    if (!fin) {
      this.#fragMode = OP_BINARY
      this.#binParts.push(payload.slice())
      this.#binTotal += payload.byteLength
      return true
    }
    const out = new Uint8Array(this.#binTotal + payload.byteLength)
    let off = 0
    for (const part of this.#binParts) {
      out.set(part, off)
      off += part.byteLength
    }
    out.set(payload, off)
    this.#binParts.length = 0
    this.#binTotal = 0
    this.#fragMode = 0
    this.emit('message', out, true)
    return true
  }

  send (data, options, cb) {
    if (typeof options === 'function') {
      cb = options
      options = undefined
    }
    if (this.#readyState !== 1) {
      const err = new Error('WebSocket is not open')
      if (typeof cb === 'function') return cb(err)
      throw err
    }
    if (data?.[PREFRAMED] === true || options?.preframed === true) {
      if (!(data instanceof Uint8Array)) throw new TypeError('Pre-framed payload must be a Uint8Array')
      this.#socket.write(data, cb)
      return
    }
    const { opcode, payload } = normalizePayload(data, options)
    const fin = options?.fin !== false
    if (payload.byteLength > 1024) {
      this.#socket.cork()
      this.#socket.write(encodeHeader(opcode, payload.byteLength, fin))
      this.#socket.write(payload, cb)
      this.#socket.uncork()
    } else {
      this.#socket.write(encodeFrame(opcode, payload, fin), cb)
    }
  }

  #sendControl (opcode, data = EMPTY, cb) {
    const payload = data === EMPTY ? EMPTY : normalizePayload(data).payload
    if (payload.byteLength > 125) throw new RangeError('Control frame payload cannot exceed 125 bytes')
    if (this.#readyState !== 1) return false
    this.#socket.write(encodeFrame(opcode, payload), cb)
    return true
  }

  ping (data, cb) {
    return this.#sendControl(OP_PING, data, cb)
  }

  pong (data, cb) {
    return this.#sendControl(OP_PONG, data, cb)
  }

  close (code = 1000, reason = '') {
    if (!isValidCloseCode(code)) throw new RangeError(`Invalid WebSocket close code: ${code}`)
    const text = String(reason)
    const reasonBytes = text === '' ? EMPTY : reasonEncoder.encode(text)
    if (reasonBytes.byteLength > 123) throw new RangeError('Close reason cannot exceed 123 UTF-8 bytes')
    if (this.#readyState >= 2) return
    this.#closeCode = code
    this.#closeReason = text
    this.#closeSent = true
    this.#readyState = 2
    if (this.#closeTimeoutMs > 0) {
      this.#closeTimer = this.#timers.setTimeout(() => this.terminate(), this.#closeTimeoutMs)
    }
    this.#socket.write(encodeCloseFrame(code, reasonBytes))
  }

  terminate () {
    if (this.#readyState === 3) return
    this.#clearCloseTimer()
    this.#readyState = 3
    this.#socket.destroy()
  }

  [Symbol.dispose] () {
    this.terminate()
  }
}
