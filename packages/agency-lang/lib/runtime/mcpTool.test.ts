import { describe, it, expect, vi } from "vitest";
import { agency } from "./agency.js";
import type { AgencyFunction } from "./agencyFunction.js";
import { makeMockCtx } from "./__tests__/testHelpers.js";
import { mcpToolToAgencyFunction, type McpTool } from "./mcpTool.js";
import { ThreadStore } from "./state/threadStore.js";
import { callFromOutside, toolArgumentsFor } from "./toolInvocation.js";

/** A `search` tool where only `query` is required. */
function searchTool(properties: Record<string, unknown> = {}): McpTool {
  return {
    name: "files__search",
    description: "Search the files.",
    serverName: "files",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
        path: { type: "string" },
        ...properties,
      },
      required: ["query"],
    },
    __mcpTool: true,
  };
}

/** Run `fn` with the arguments a model sent, the way a model's call reaches
 *  a tool, and return what the server was sent. */
async function serverGets(
  modelArgs: Record<string, unknown>,
  tool: McpTool = searchTool(),
  bind: (fn: AgencyFunction) => AgencyFunction = (fn) => fn,
): Promise<unknown> {
  const callTool = vi.fn(async () => "found");
  const fn = bind(mcpToolToAgencyFunction(tool, callTool));
  const { namedArgs } = toolArgumentsFor(fn, { arguments: modelArgs });
  const ctx = makeMockCtx();
  await agency.withTestContext({ ctx, stack: ctx.stateStack, threads: new ThreadStore() }, (run) =>
    fn.invoke(run, callFromOutside(namedArgs)),
  );
  expect(callTool).toHaveBeenCalledTimes(1);
  return callTool.mock.calls[0];
}

describe("mcpToolToAgencyFunction", () => {
  it("names the function for the server, and calls the server by the tool's own name", async () => {
    const fn = mcpToolToAgencyFunction(searchTool(), async () => "found");
    expect(fn.name).toBe("files__search");
    expect(fn.module).toBe("mcp:files");
    expect(fn.toolDefinition?.description).toBe("Search the files.");
    expect(await serverGets({ query: "x", limit: 3, path: "src" })).toEqual([
      "files",
      "search",
      { query: "x", limit: 3, path: "src" },
    ]);
  });

  it("sends only the arguments the model gave", async () => {
    expect(await serverGets({ query: "x" })).toEqual(["files", "search", { query: "x" }]);
    expect(await serverGets({ query: "x", path: "src" })).toEqual([
      "files",
      "search",
      { query: "x", path: "src" },
    ]);
  });

  it("still refuses a call that leaves out a required argument", async () => {
    const fn = mcpToolToAgencyFunction(searchTool(), async () => "found");
    const ctx = makeMockCtx();
    const call = agency.withTestContext(
      { ctx, stack: ctx.stateStack, threads: new ThreadStore() },
      (run) => fn.invoke(run, callFromOutside({ limit: 3 })),
    );
    await expect(call).rejects.toThrow("Missing required argument 'query'");
  });

  it("treats every parameter as optional when the schema has no required list", () => {
    const tool = { ...searchTool(), inputSchema: { type: "object", properties: { a: {} } } };
    const fn = mcpToolToAgencyFunction(tool, async () => "");
    expect(fn.params.map((param) => param.hasDefault)).toEqual([true]);
  });

  it("refuses a tool whose name does not start with its server's", () => {
    const tool = { ...searchTool(), name: "other__search" };
    expect(() => mcpToolToAgencyFunction(tool, async () => "")).toThrow(
      'expected prefix "files__"',
    );
  });
});

describe("a null from the model", () => {
  it("is dropped for a parameter whose schema does not allow it", async () => {
    expect(await serverGets({ query: "x", path: null })).toEqual([
      "files",
      "search",
      { query: "x" },
    ]);
  });

  it("is kept for a parameter whose schema allows it", async () => {
    const tool = searchTool({ assignee: { type: ["string", "null"] } });
    expect(await serverGets({ query: "x", assignee: null }, tool)).toEqual([
      "files",
      "search",
      { query: "x", assignee: null },
    ]);
  });

  it("is dropped when an older schema's shared type does not allow it", async () => {
    const tool = searchTool({ owner: { $ref: "#/definitions/Name" } });
    tool.inputSchema.$schema = "http://json-schema.org/draft-07/schema#";
    tool.inputSchema.definitions = { Name: { type: "string" } };
    expect(await serverGets({ query: "x", owner: null }, tool)).toEqual([
      "files",
      "search",
      { query: "x" },
    ]);
  });

  it("is kept when the schema says too little to tell", async () => {
    const unreadable = { if: { type: "string" }, then: { minLength: 1 } };
    const tool = searchTool({ assignee: unreadable });
    expect(await serverGets({ query: "x", assignee: null }, tool)).toEqual([
      "files",
      "search",
      { query: "x", assignee: null },
    ]);
  });
});

describe(".partial() on an MCP tool", () => {
  const bindPath = (fn: AgencyFunction) => fn.partial({ path: "src" });

  it("leaves the bound parameter out of the schema the model sees", () => {
    const fn = bindPath(mcpToolToAgencyFunction(searchTool(), async () => ""));
    const seen = (fn.toolDefinition?.schema as { toJSONSchema: () => any }).toJSONSchema();
    expect(Object.keys(seen.properties)).toEqual(["query", "limit"]);
    expect(seen.required).toEqual(["query"]);
  });

  it("sends the bound value with the arguments the model gave", async () => {
    expect(await serverGets({ query: "x" }, searchTool(), bindPath)).toEqual([
      "files",
      "search",
      { query: "x", path: "src" },
    ]);
  });
});
