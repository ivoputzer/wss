import type { EventEmitter } from 'node:events'
import type { IncomingMessage, Server as HttpServer, ServerOptions as HttpServerOptions } from 'node:http'
import type { Server as HttpsServer, ServerOptions as HttpsServerOptions } from 'node:https'
import type { AddressInfo, ListenOptions } from 'node:net'
import type { Duplex } from 'node:stream'

export type UnderlyingServer = HttpServer | HttpsServer
export type PayloadData = string | Uint8Array | ArrayBuffer | ArrayBufferView
export type ConnectionListener = (ws: WebSocketConnection, request: IncomingMessage) => void
export type SubprotocolSelector = (
  protocols: string[],
  request: IncomingMessage
) => string | false | null | undefined
export type OriginVerifier = (origin: string | undefined, request: IncomingMessage) => boolean

export interface TimerAdapter {
  setTimeout (fn: () => void, ms: number): unknown
  clearTimeout (id: unknown): void
}

export interface SendOptions {
  binary?: boolean
  fin?: boolean
  preframed?: boolean
}

export interface PreframeOptions {
  binary?: boolean
  fin?: boolean
}

export interface BroadcastOptions extends PreframeOptions {
  maxBufferedAmount?: number
}

export interface WebSocketConnectionOptions {
  maxPayload?: number
  protocol?: string
  zeroCopyBinary?: boolean
  closeTimeoutMs?: number
  timers?: TimerAdapter
}

export interface WebSocketServerOptions {
  server?: UnderlyingServer | null
  noServer?: boolean
  closeServer?: boolean
  path?: string | null
  maxPayload?: number
  subprotocols?: Iterable<string> | SubprotocolSelector | null
  verifyOrigin?: OriginVerifier | null
  zeroCopyBinary?: boolean
  closeTimeoutMs?: number
  timers?: TimerAdapter
  backlog?: number
  port?: number
  host?: string
}

export type ServerOptions = HttpServerOptions & HttpsServerOptions & WebSocketServerOptions

export class WebSocketConnection extends EventEmitter {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3

  readonly CONNECTING = 0
  readonly OPEN = 1
  readonly CLOSING = 2
  readonly CLOSED = 3

  constructor (socket: Duplex, options?: WebSocketConnectionOptions)

  readonly readyState: 0 | 1 | 2 | 3
  readonly protocol: string
  readonly bufferedAmount: number
  readonly remoteAddress: string | undefined

  feedHead (head: Uint8Array | null | undefined): void

  send (data: PayloadData, callback?: (err?: Error | null) => void): void
  send (data: PayloadData, options: SendOptions | undefined, callback?: (err?: Error | null) => void): void

  ping (data?: PayloadData, callback?: (err?: Error | null) => void): boolean
  pong (data?: PayloadData, callback?: (err?: Error | null) => void): boolean

  close (code?: number, reason?: string): void
  terminate (): void
  [Symbol.dispose] (): void

  on (event: 'message', listener: (data: string | Uint8Array, isBinary: boolean) => void): this
  on (event: 'ping' | 'pong', listener: (data: Uint8Array) => void): this
  on (event: 'close', listener: (code: number, reason: string) => void): this
  on (event: 'error', listener: (err: Error) => void): this
  on (event: 'drain', listener: () => void): this
  on (event: string | symbol, listener: (...args: any[]) => void): this

  once (event: 'message', listener: (data: string | Uint8Array, isBinary: boolean) => void): this
  once (event: 'ping' | 'pong', listener: (data: Uint8Array) => void): this
  once (event: 'close', listener: (code: number, reason: string) => void): this
  once (event: 'error', listener: (err: Error) => void): this
  once (event: 'drain', listener: () => void): this
  once (event: string | symbol, listener: (...args: any[]) => void): this
}

export class WebSocketServer extends EventEmitter {
  constructor (connectionListener?: ConnectionListener)
  constructor (options?: ServerOptions, connectionListener?: ConnectionListener)

  readonly clients: ReadonlySet<WebSocketConnection>
  readonly listening: boolean

  handleUpgrade (
    request: IncomingMessage,
    socket: Duplex,
    head: Uint8Array,
    callback: ConnectionListener
  ): WebSocketConnection | null

  broadcast (data: PayloadData, options?: BroadcastOptions): number

  address (): AddressInfo | string | null

  listen (port?: number, hostname?: string, backlog?: number, listeningListener?: () => void): this
  listen (port?: number, hostname?: string, listeningListener?: () => void): this
  listen (port?: number, backlog?: number, listeningListener?: () => void): this
  listen (port?: number, listeningListener?: () => void): this
  listen (path: string, backlog?: number, listeningListener?: () => void): this
  listen (path: string, listeningListener?: () => void): this
  listen (options: ListenOptions, listeningListener?: () => void): this
  listen (handle: unknown, backlog?: number, listeningListener?: () => void): this
  listen (handle: unknown, listeningListener?: () => void): this

  close (callback?: (err?: Error) => void): this
  [Symbol.dispose] (): void

  on (event: 'connection', listener: ConnectionListener): this
  on (event: 'listening' | 'close', listener: () => void): this
  on (event: 'error', listener: (err: Error) => void): this
  on (event: string | symbol, listener: (...args: any[]) => void): this

  once (event: 'connection', listener: ConnectionListener): this
  once (event: 'listening' | 'close', listener: () => void): this
  once (event: 'error', listener: (err: Error) => void): this
  once (event: string | symbol, listener: (...args: any[]) => void): this
}

export { WebSocketServer as Server }

export function preframeMessage (data: PayloadData, options?: PreframeOptions): Uint8Array

export function createServer (connectionListener?: ConnectionListener): WebSocketServer
export function createServer (options: ServerOptions, connectionListener?: ConnectionListener): WebSocketServer

export function createServerFrom (
  server: UnderlyingServer,
  connectionListener?: ConnectionListener,
  options?: WebSocketServerOptions
): WebSocketServer
export function createServerFrom (
  server: UnderlyingServer,
  options: WebSocketServerOptions,
  connectionListener?: ConnectionListener
): WebSocketServer

export default WebSocketServer
