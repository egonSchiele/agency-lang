import { currentRun } from "../runtime/asyncContext.js";
import {
  hasInterrupts,
  interruptSummary,
  interruptWithHandlers,
  isApproved,
  nobodyToAsk,
} from "../runtime/interrupts.js";
import type { McpCallTool, McpCallToolOrFailure } from "../runtime/mcpTool.js";
import { runtimeFailure } from "../runtime/result.js";

const EFFECT = "mcp::call";

/** The origin every `mcp::call` interrupt has carried, which a handler can
 *  read as `intr.origin`. */
const ORIGIN = "<ts-helper>";

/** Wrap a real callTool so each call raises `mcp::call` first, and reaches
 *  the server only when the interrupt is approved. Every handler is asked,
 *  as for any raise. Any other outcome is a failure marked `rejected`, the
 *  one a rejected Agency function gives, so the tool loop handles both the
 *  same way.
 *
 *  That includes a call no handler answered. An Agency function would pause
 *  the run there. An MCP call cannot: a checkpoint does not restore an MCP
 *  tool, so the call could not run after the answer.
 *
 *  The raise asks the handlers directly (`interruptWithHandlers`), as
 *  `raiseOrRefuse.ts` does. It does not run in a step of its own. A step
 *  can stop for other reasons, a time limit that ran out or a debugger
 *  stop, and each of those is an interrupt too. This function would have
 *  to tell them apart from an unanswered `mcp::call`. Asking directly, the
 *  only interrupt that comes back is the one raised here. */
export function callToolWithInterrupt(realCallTool: McpCallTool): McpCallToolOrFailure {
  return async (server, tool, args) => {
    // The run is only current until this function's first await.
    const run = currentRun();
    const response = await interruptWithHandlers(
      run,
      EFFECT,
      `MCP tool call: ${server} → ${tool}`,
      { server, tool, args },
      ORIGIN,
    );
    if (isApproved(response)) {
      return realCallTool(server, tool, args);
    }
    if (hasInterrupts(response)) {
      const [unanswered] = response;
      run.log.interruptResolved({
        interruptId: unanswered.interruptId,
        outcome: "rejected",
        resolvedBy: null,
        interrupt: interruptSummary(unanswered),
      });
      return runtimeFailure(nobodyToAsk(EFFECT), { rejected: true });
    }
    return runtimeFailure(response?.value ?? "interrupt rejected", { rejected: true });
  };
}
