import type { IncomingMessage, Server as HttpServer, ServerOptions as HttpServerOptions } from 'node:http'
import type { Server as HttpsServer, ServerOptions as HttpsServerOptions } from 'node:https'
import type { AddressInfo, ListenOptions } from 'node:net'
import { WebSocket, WebSocketServer, type ServerOptions as WsServerOptions } from 'ws'

export type UnderlyingServer = HttpServer | HttpsServer
export type ConnectionListener = (ws: WebSocket, request: IncomingMessage) => void
export type ServerOptions = HttpServerOptions & HttpsServerOptions & WsServerOptions

export class Server extends WebSocketServer {
  listening: boolean

  constructor (options?: WsServerOptions, callback?: () => void)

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
}

export function createServerFrom (
  server: UnderlyingServer,
  connectionListener?: ConnectionListener,
  options?: WsServerOptions
): Server

export function createServer (connectionListener?: ConnectionListener): Server
export function createServer (options: ServerOptions, connectionListener?: ConnectionListener): Server

export default Server
