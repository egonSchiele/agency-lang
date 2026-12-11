// The HTTP listener in front of an agent handler: it reads the connection
// from the request's headers and the caller's address from the socket.
import http from "http";
import type { Logger } from "../../logger.js";
import {
  DEFAULT_HOST,
  defaultAllowedHosts,
  isLoopbackHost,
  makeGuardedRequestListener,
  parseJsonBody,
} from "../http/security.js";
import type { AgentHandler, AgentRequest } from "./agentHandler.js";
import { KEEP_ALIVE_MS, keptAliveReply } from "./keptAliveReply.js";
import type { AgentReply } from "./replies.js";
import {
  CALLBACKS_HEADER,
  CONNECTION_HEADER,
  TRACE_HEADER,
} from "../../runtime/connections/messages.js";

export const DEFAULT_AGENT_PORT = 8700;

export type ListenerConfig = {
  handler: AgentHandler;
  port: number;
  /** Interface to bind to. Default "127.0.0.1" (loopback only). */
  host?: string;
  /** The host names this agent answers to, as requests arrive: the name
   *  callers use, such as a Tailscale name, or the name a proxy in front
   *  of it sends, such as `localhost`. A request must name the bound
   *  address or one of these in its `Host` header. Required when
   *  listening on every address. */
  allowedHosts?: string[];
  logger: Logger;
  /** How often a space is sent to keep a slow reply alive. Defaults to
   *  `KEEP_ALIVE_MS`. A test passes a short one. */
  keepAliveMs?: number;
};

/** The addresses that mean "every interface", which name no host. */
const EVERY_ADDRESS = ["0.0.0.0", "::"];

/** The `Host` values a request to this server may carry.
 *
 *  This server has no server-wide key, and `/connect` takes no credential,
 *  so the `Host` check is what stops DNS rebinding. A web page that someone
 *  on the network opens can point its own domain at this server's address.
 *  Its requests carry the page's domain as `Host`. A caller that was given
 *  this agent's address carries that address. Without the check, the page
 *  could connect and read the reply, which carries the connection's
 *  secret.
 *
 *  The list is the bound address and the names the owner gave. Listening
 *  on every address names no host, so the owner has to give at least one. */
export function agentAllowedHosts(host: string, extra: string[]): string[] {
  if (isLoopbackHost(host)) {
    return [...(defaultAllowedHosts(host) ?? []), ...extra];
  }
  if (EVERY_ADDRESS.includes(host)) {
    if (extra.length === 0) {
      throw new Error(
        `Listening on ${host} takes requests on every address, so say which names callers use ` +
          `for this agent with --allowed-host, for example --allowed-host bmo.my-tailnet.ts.net.`,
      );
    }
    return extra;
  }
  // A `Host` header writes an IPv6 address in brackets.
  const bound = host.includes(":") ? `[${host}]` : host;
  return [bound, ...extra];
}

const BEARER = /^Bearer (.+)$/;

/** The connection a request names, or undefined when either header is
 *  missing. The handler checks the pair against its store. */
function connectionOf(req: http.IncomingMessage): AgentRequest["connection"] {
  const id = req.headers[CONNECTION_HEADER];
  const secret = BEARER.exec(req.headers.authorization ?? "")?.[1];
  if (typeof id !== "string" || secret === undefined) {
    return undefined;
  }
  return { id, secret };
}

/** A header sent once, or undefined. */
function headerOf(req: http.IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === "string" ? value : undefined;
}

export function startListener(config: ListenerConfig): http.Server {
  const { handler, port, logger } = config;
  const host = config.host ?? DEFAULT_HOST;
  const allowedHosts = agentAllowedHosts(host, config.allowedHosts ?? []);

  const listener = makeGuardedRequestListener({
    logger,
    // No server-wide key: each connection has a secret of its own, which
    // the handler checks. The `Host` check below is always on because of
    // that.
    apiKey: undefined,
    allowedHosts,
    inner: async (req, res, ctx) => {
      // A caller that closes its connection has stopped waiting. A call
      // held for its owner's answer is dropped then. Listened for before
      // the body is read, so a close while it arrives is not missed.
      const gone = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) {
          gone.abort();
        }
      });
      const body = ctx.method === "POST" ? await parseJsonBody(req) : undefined;
      const alive = keptAliveReply(res, config.keepAliveMs ?? KEEP_ALIVE_MS);
      const keptAlive = (result: AgentReply | null): boolean => {
        const sent = alive.finish(result);
        if (sent) {
          logger.info(`${ctx.method} ${ctx.path} → 200, kept alive (${Date.now() - ctx.start}ms)`);
        }
        return sent;
      };
      let result: AgentReply;
      try {
        result = await handler({
          method: ctx.method,
          path: ctx.path,
          body,
          connection: connectionOf(req),
          address: req.socket.remoteAddress ?? "",
          signal: gone.signal,
          onRunStarted: alive.start,
          writeLine: alive.line,
          unsentBytes: alive.unsent,
          callbacks: headerOf(req, CALLBACKS_HEADER),
          trace: headerOf(req, TRACE_HEADER),
        });
      } catch (error) {
        // The headers may have gone, so the 500 the listener would send
        // cannot be. The caller gets a failure in the body.
        if (keptAlive(null)) {
          logger.error(`${ctx.method} ${ctx.path} failed after its reply began: ${String(error)}`);
          return;
        }
        throw error;
      }
      if (keptAlive(result)) {
        return;
      }
      if (result.status === 204) {
        ctx.sendStatus(204);
        return;
      }
      if (result.bytes === undefined) {
        ctx.sendJson(result.status, result.body);
        return;
      }
      // The agent's picture: bytes, not JSON.
      res.writeHead(result.status, {
        "Content-Type": result.bytes.type,
        "Content-Length": result.bytes.data.length,
      });
      res.end(result.bytes.data);
      logger.info(`${ctx.method} ${ctx.path} → ${result.status} (${Date.now() - ctx.start}ms)`);
    },
  });

  const server = http.createServer(listener);
  server.listen(port, host, () => {
    const bound = server.address();
    const actualPort = typeof bound === "object" && bound !== null ? bound.port : port;
    logger.info(`Agent server listening on http://${host}:${actualPort}`);
    if (!isLoopbackHost(host)) {
      logger.info(
        `Listening on ${host}. Any machine that can reach this address can ask to connect.`,
      );
      logger.info(`Requests must name one of: ${allowedHosts.join(", ")}`);
    }
  });
  return server;
}
