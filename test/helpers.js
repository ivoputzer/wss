import { generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import tls from 'node:tls'

function der (tag, ...chunks) {
  const body = Buffer.concat(chunks)
  const len = body.length < 128
    ? [body.length]
    : body.length < 256
      ? [0x81, body.length]
      : [0x82, body.length >> 8, body.length & 0xff]
  return Buffer.concat([Buffer.from([tag, ...len]), body])
}

const oid = (hex) => der(0x06, Buffer.from(hex, 'hex'))

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const alg = der(0x30, oid('2b6570'))
const name = der(0x30, der(0x31, der(0x30, oid('550403'), der(0x0c, Buffer.from('localhost')))))
const validity = der(0x30, der(0x17, Buffer.from('200101000000Z')), der(0x17, Buffer.from('491231235959Z')))
const san = der(0x30,
  der(0x82, Buffer.from('localhost')),
  der(0x87, Buffer.of(127, 0, 0, 1)),
  der(0x87, Buffer.from('00000000000000000000000000000001', 'hex'))
)
const tbs = der(0x30,
  der(0xa0, Buffer.of(0x02, 0x01, 0x02)),
  Buffer.of(0x02, 0x01, 0x01),
  alg,
  name,
  validity,
  name,
  publicKey.export({ type: 'spki', format: 'der' }),
  der(0xa3, der(0x30, der(0x30, oid('551d11'), der(0x04, san))))
)
const certDer = der(0x30, tbs, alg, der(0x03, Buffer.of(0), sign(null, tbs, privateKey)))
const dataOid = oid('2a864886f70d010701')
const keyBag = der(0x30, oid('2a864886f70d010c0a0101'), der(0xa0, privateKey.export({ type: 'pkcs8', format: 'der' })))
const certBag = der(0x30, oid('2a864886f70d010c0a0103'), der(0xa0, der(0x30, oid('2a864886f70d01091601'), der(0xa0, der(0x04, certDer)))))
const safe = der(0x30, dataOid, der(0xa0, der(0x04, der(0x30, keyBag, certBag))))

export const key = privateKey.export({ type: 'pkcs8', format: 'pem' })
export const cert = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64')}\n-----END CERTIFICATE-----\n`
export const pfx = der(0x30, Buffer.of(0x02, 0x01, 0x03), der(0x30, dataOid, der(0xa0, der(0x04, der(0x30, safe)))))

if (tls.setDefaultCACertificates) {
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), cert])
} else {
  const createSecureContext = tls.createSecureContext
  tls.createSecureContext = (options = {}) => createSecureContext({
    ...options,
    ca: options.ca ? [options.ca, cert].flat() : [...tls.rootCertificates, cert]
  })
}

export async function listen (server, ...args) {
  server.listen(...args)
  await once(server, 'listening')
  return server
}

export function close (server) {
  return new Promise((resolve, reject) => {
    server.close((err) => err ? reject(err) : resolve())
  })
}

export function address (server, protocol = 'ws', path = '/') {
  const { address: ip, family, port } = server.address()
  const host = family === 'IPv6' ? `[${ip === '::' ? '::1' : ip}]` : ip
  return `${protocol}://${host}:${port}${path}`
}

export function connect (url, protocols) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols)
    ws.addEventListener('open', () => resolve(ws), { once: true })
    ws.addEventListener('error', (event) => reject(event.error ?? new Error(`cannot connect to ${url}`)), { once: true })
  })
}

export async function receive (url, protocols) {
  const ws = new WebSocket(url, protocols)
  try {
    const [{ data }] = await once(ws, 'message')
    return data
  } finally {
    ws.close()
  }
}
