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
import { CONNECTION_HEADER } from "../../runtime/connections/messages.js";

export const DEFAULT_AGENT_PORT = 8700;

export type AgentServerConfig = {
  handler: AgentHandler;
  port: number;
  /** Interface to bind to. Default "127.0.0.1" (loopback only). */
  host?: string;
  logger: Logger;
};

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

export function startAgentServer(config: AgentServerConfig): http.Server {
  const { handler, port, logger } = config;
  const host = config.host ?? DEFAULT_HOST;

  const listener = makeGuardedRequestListener({
    logger,
    // No server-wide key: each connection has a secret of its own, which
    // the handler checks.
    apiKey: undefined,
    allowedHosts: defaultAllowedHosts(host),
    inner: async (req, _res, ctx) => {
      const body = ctx.method === "POST" ? await parseJsonBody(req) : undefined;
      const result = await handler({
        method: ctx.method,
        path: ctx.path,
        body,
        connection: connectionOf(req),
        address: req.socket.remoteAddress ?? "",
      });
      ctx.sendJson(result.status, result.body);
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
    }
  });
  return server;
}
