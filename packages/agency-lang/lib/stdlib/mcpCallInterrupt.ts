import { agency } from "../runtime/agency.js";
import { currentRun } from "../runtime/asyncContext.js";
import { hasInterrupts, interruptSummary, isApproved, nobodyToAsk } from "../runtime/interrupts.js";
import type { McpCallTool, McpCallToolOrFailure } from "../runtime/mcpTool.js";
import { runtimeFailure } from "../runtime/result.js";

const EFFECT = "mcp::call";

/** Wrap a real callTool so each invocation raises `mcp::call` and calls the
 *  underlying tool ONLY on an explicit approve. Runs inside a fresh resumable
 *  scope so agency.interrupt always has a Runner-seeded frame. FAIL-CLOSED:
 *  any other outcome is a failure marked `rejected`, the one a rejected
 *  Agency function gives, so the tool loop handles both the same way.
 *
 *  That includes a call no handler answered. An Agency function would pause
 *  the run there. An MCP call cannot: a checkpoint does not restore an MCP
 *  tool, so the call could not run after the answer. */
export function gate(realCallTool: McpCallTool): McpCallToolOrFailure {
  return async (server, tool, args) => {
    // The run is only current until this function's first await.
    const run = currentRun();
    const response = await agency.withResumableScope({ name: `mcp:${server}:${tool}` }, async (s) =>
      s.step(() =>
        agency.interrupt({
          effect: EFFECT,
          message: `MCP tool call: ${server} → ${tool}`,
          data: { server, tool, args },
        }),
      ),
    );
    if (isApproved(response)) {
      return realCallTool(server, tool, args);
    }
    if (hasInterrupts(response)) {
      // The log has this interrupt as still waiting for a person. Record
      // that it was refused, since the run goes on without an answer.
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
