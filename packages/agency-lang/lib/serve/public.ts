// The public surface a host app imports to serve compiled Agency modules:
//   import { createServeHandler, collectServeMetadata } from "agency-lang/serve";
export { createServeHandler } from "./createServeHandler.js";
export type { ServeHandler, CreateServeHandlerOptions } from "./createServeHandler.js";
// Serving a program's `public` nodes to other agents
// (docs/dev/hosting/agent-connections.md).
export { createAgentHandler } from "./agent/createAgentHandler.js";
export type { AgentHandlerOptions } from "./agent/createAgentHandler.js";
export type { AgentHandle, AgentHandler, AgentRequest, AgentReply } from "./agent/agentHandler.js";
export type {
  AnswerOutcome,
  OnPausedCallEnded,
  OnUnansweredInterrupts,
  PausedCall,
  PausedCallEndReason,
} from "./agent/pausedCalls.js";
export type { ConnectionStore, StoredConnection } from "./agent/connectionStore.js";
export type { Caller } from "../runtime/connections/messages.js";
// The HTTP listener in front of an agent handler, for an app that makes
// the handler itself. It does the three things such a listener must: the
// `Host` check, dropping a call whose caller left, and keeping a slow
// reply alive.
export { startListener, DEFAULT_AGENT_PORT } from "./agent/agentServer.js";
export type { ListenerConfig } from "./agent/agentServer.js";
// Serve a program to other agents on this machine, and add it to the list
// in `<agency home>/agents/` (docs/dev/agents/agent-listening.md).
export { listen } from "./agent/listen.js";
export type { ListenOptions, Listening } from "./agent/listen.js";
// What a host stores in `keyHashes` for a key it made.
export { hashKey } from "./agent/provesName.js";
export { collectServeMetadata } from "./metadata.js";
export type { ServeMetadata } from "./metadata.js";
// Bind per-module log/observability config at import time (see the helper's
// doc comment): a host serving many compiled modules from one process wraps
// each module's import in this so that module traces to its own destination.
export { withRuntimeConfigOverrides } from "../runtime/configOverrides.js";
export type { RouteResult, HandlerConfig } from "./http/adapter.js";
// The per-invocation options a host attaches to a single call (4th arg of a
// ServeHandler). The internal resolver/resolved types stay runtime-private.
export type { InvocationOptions } from "../runtime/invocationOptions.js";
export type { ExportedItem, ExportedFunction, ExportedNode } from "./types.js";
export type { InterruptEffect } from "../symbolTable.js";
export type { Logger } from "../logger.js";
