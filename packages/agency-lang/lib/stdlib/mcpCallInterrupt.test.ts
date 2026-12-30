import { describe, it, expect, vi } from "vitest";
import { agency } from "../runtime/agency.js";
import { currentRun, withPushedHandler } from "../runtime/asyncContext.js";
import { approve, reject } from "../runtime/interrupts.js";
import { withResumableScope } from "../runtime/resumableScope.js";
import { ThreadStore } from "../runtime/state/threadStore.js";
import { makeMockCtx } from "../runtime/__tests__/testHelpers.js";
import { callToolWithInterrupt } from "./mcpCallInterrupt.js";

type Handler = (interrupt: unknown) => Promise<unknown>;

/** Call an MCP tool inside an outer scope and step, as the agent would.
 *  `handlers` go from the innermost out. Gives what the call returned, how
 *  often the server was called, and the statelog's resolved interrupts. */
async function callMcpTool(handlers: Handler[]) {
  const ctx = makeMockCtx();
  const logged = vi.spyOn(ctx.statelogClient, "interruptResolved");
  const server = vi.fn(async () => "RESULT");
  const callTool = callToolWithInterrupt(server);
  const call = handlers.reduce<() => Promise<any>>(
    (inner, handler) => () => {
      const run = currentRun();
      return withPushedHandler(run.ctx, handler as any, inner, [], run.stack);
    },
    () => callTool("github", "create_pr", { title: "x" }),
  );
  const result = await agency.withTestContext(
    { ctx, stack: ctx.stateStack, threads: new ThreadStore() },
    () => withResumableScope({ name: "outer" }, async (scope) => scope.step(call)),
  );
  const outcomes = logged.mock.calls.map(([event]: any[]) => event.outcome);
  return { result, server, outcomes };
}

describe("callToolWithInterrupt", () => {
  it("calls the server on an approval and returns its text", async () => {
    const { result, server } = await callMcpTool([async () => approve("ok")]);
    expect(server).toHaveBeenCalledWith("github", "create_pr", { title: "x" });
    expect(result).toBe("RESULT");
  });

  it("returns a rejected failure with the handler's reason", async () => {
    const { result, server } = await callMcpTool([async () => reject("use staging")]);
    expect(server).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, rejected: true, error: "use staging" });
  });

  it("says the interrupt was rejected when the handler gave no reason", async () => {
    const { result, server } = await callMcpTool([async () => reject()]);
    expect(server).not.toHaveBeenCalled();
    expect(result).toMatchObject({ rejected: true, error: "interrupt rejected" });
  });

  it("asks every handler, and an outer rejection beats an inner approval", async () => {
    const inner = vi.fn(async () => approve());
    const outer = vi.fn(async () => reject("outer said no"));
    const { result, server } = await callMcpTool([inner, outer]);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).toHaveBeenCalledTimes(1);
    expect(server).not.toHaveBeenCalled();
    expect(result).toMatchObject({ rejected: true, error: "outer said no" });
  });

  it("refuses a call no handler answers, and logs it as rejected", async () => {
    const { result, server, outcomes } = await callMcpTool([]);
    expect(server).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      rejected: true,
      error: 'Nobody approved "mcp::call", and this call cannot pause to ask.',
    });
    expect(outcomes).toEqual(["passed", "rejected"]);
  });

  it("refuses a call a handler sent on to a person, even beside an approval", async () => {
    const { result, server } = await callMcpTool([
      async () => approve(),
      async () => ({ type: "propagate" }),
    ]);
    expect(server).not.toHaveBeenCalled();
    expect(result).toMatchObject({ rejected: true });
  });

  it("raises the effect, message, data, and origin that policies match on", async () => {
    const handler = vi.fn(async () => approve());
    await callMcpTool([handler]);
    expect(handler).toHaveBeenCalledWith({
      effect: "mcp::call",
      message: "MCP tool call: github → create_pr",
      data: { server: "github", tool: "create_pr", args: { title: "x" } },
      origin: "<ts-helper>",
    });
  });
});
