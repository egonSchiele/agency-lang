// The types the two "#platform" files share (platform.node.ts and
// platform.browser.ts).

import type { Host } from "../host/host.js";
import type { AttachFunctions } from "./attachedDebugger.js";
import type { RuntimeContext } from "./state/context.js";
import type { GraphState } from "./types.js";

/** The one field of StatelogClient provider loading needs. Structural so
 *  the runtime bootstrap can pass its client without this file importing
 *  the statelog module. */
export type LocalModelEventSink = {
  localModelLoaded(args: {
    model?: string;
    entryPath?: string;
    entrySource: string;
  }): Promise<void>;
};

/** What `runNode` hands `registerAttach`: the context, the node, the host
 *  the run uses, and the four driver functions bound by the runtime that
 *  owns the context (see `attachFunctionsFor`). */
export type RegisterAttachArgs = {
  ctx: RuntimeContext<GraphState>;
  nodeName: string;
  host: Host;
  functions: AttachFunctions;
};

/** The functions that act on the messages of a run's child, for a child
 *  that is not a process this run started: a connected agent's run
 *  (connections/remoteRun.ts). They are the ones `run()` uses for a child
 *  process, and they live in ipc.ts, which is Node-only. So code that a
 *  browser bundle contains reaches them through "#platform". Only their
 *  types are named here. */
export type ChildSessions = Pick<
  typeof import("./ipc.js"),
  | "handleChildSessionMessage"
  | "sourceOfChildInterrupt"
  | "collectSubprocessResponses"
  | "forwardableCallbackNames"
>;

/** What provider loading reads from the execution context. */
export type ProviderLoadingContext = {
  providerModules?: string[];
  smoltalkDefaults?: { provider?: string; model?: string };
  statelogClient?: LocalModelEventSink;
};
