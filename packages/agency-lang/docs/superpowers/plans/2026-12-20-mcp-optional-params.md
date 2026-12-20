# Let a model leave out an MCP tool's optional parameters

Written 2026-12-20, rewritten the same day after an architecture review, and updated after the plan review (`2026-12-20-mcp-optional-params-review.md`). Base: agency-lang `de36d0967`, `@agency-lang/mcp` 0.0.6.

**Problem:** every MCP tool call that leaves out an optional parameter fails with "Missing required argument".

**Fix:** move the code that turns an MCP tool into an Agency function out of `@agency-lang/mcp` and into agency-lang, and make it read which parameters the tool requires.

## What changed after the plan review

All nine findings hold, and all are in the plan now.

- **CI does run the MCP package's unit tests.** I had said it does not. The step runs every sibling package without naming them.
- **A test must prove that the approval gate is still there.** The only check today counts calls to a mock that this plan removes.
- **`.partial()` on an MCP tool is broken too, and is fixed here** (Step 3).
- The smaller fixes are in Steps 1, 2 and 5, and under "Risks".

## What happens today

I ran the real adapter with a `search` tool that has `query` (required), `limit` and `path`:

| The model calls | Today | With a trial fix |
|---|---|---|
| `{ query: "x" }` | `Missing required argument 'limit'` | the server gets `{ query: "x" }` |
| `{ query: "x", path: "src" }` | `Missing required argument 'limit'` | the server gets both |
| all three | works | works |
| `{ limit: 3 }` | `Missing required argument 'query'` | the same error, which is right |

`packages/mcp/src/toolAdapter.ts` marks every parameter as required and never reads the schema's `required` list.

`.partial()` on an MCP tool fails in a similar way. Bind `repo`, and the schema the model sees still lists `repo` as required. A model that follows the schema sends it, and the call fails with `Unknown named argument 'repo'`.

## The `null` problem

Agency drops a `null` argument when its parameter has a default, because models often write `null` for a parameter they mean to leave out. Once optional MCP parameters count as having a default, their `null`s would be dropped too. For some tools `null` means something. Linear's `save_issue` takes `assignee: null` to remove the assignee. Without care, that call would change nothing and report success.

So a parameter whose schema allows `null` must keep it.

## Steps

One pull request for the code, then one small commit to release the package.

### 1. Move the adapter. Small effort, required.

- Add `lib/runtime/mcpTool.ts` with `mcpToolToAgencyFunction` and the `McpTool` type, and export both from `agency-lang/runtime`. This adds no dependency: the adapter uses only `AgencyFunction` and zod.
- In `lib/stdlib/mcp.ts`, both places that build tools call it directly. Its local `McpTool` type goes away.
- Remove the adapter from `mcpBridge.mjs` and its header comment, from `mcpBridge.d.mts`, the test mocks, and `fakeMcpPackage.mjs`. The bridge's tool types become `McpTool`.
- In the MCP package, `mcp.ts` imports the adapter and the type from `agency-lang/runtime`, and still exports both. Delete `toolAdapter.ts`. Its `isMcpTool` is used only by its own test, so it goes too. `mcp.integration.test.ts` imports the adapter from the deleted file, so its import changes in the same pull request.
- `mcpShapedTool` in `lib/runtime/promptTestHelpers.ts` is a hand-written copy of what the adapter makes. Build it with the adapter. The two tests that use it then check the real shape.

A released 0.0.6 keeps working with the new agency-lang. It already hands over the plain tool descriptions that the adapter reads.

### 2. Read the schema. Small effort, high impact.

The schema's optional parts are filled in once, and one function turns a property into an Agency parameter:

```ts
const schema: ObjectSchema = { properties: {}, required: [], ...tool.inputSchema };

function paramFor(name: string, schema: ObjectSchema): FuncParam {
  return {
    name,
    hasDefault: !schema.required.includes(name),
    defaultValue: undefined,
    variadic: false,
    acceptsNull: allowsNull(schema.properties[name], schema),
  };
}
```

- The tool sends the server only the arguments that were given. `AgencyFunction.namedArguments` already does this for tools an agent writes.
- A tool with no `required` list has only optional parameters, as JSON Schema says.
- `acceptsNull` is a new optional field on `FuncParam`, next to `acceptsResult`. `dropNullDefaultedArgs` leaves such a parameter's `null` alone. Nothing else sets the field, so Agency functions behave as before.
- `allowsNull` asks zod about one property at a time, with the schema's `$schema`, `$defs` and `definitions`. Older schemas keep shared types under `definitions`, and zod reads them only when `$schema` names the older version. zod throws on some schemas, such as `if`/`then`. Then the answer is yes, so the server sees what the model wrote.

### 3. Fix `.partial()` on an MCP tool. Small effort, medium impact.

`buildReducedSchema` in `agencyFunction.ts` removes bound parameters from a zod schema, and returns a plain JSON Schema unchanged.

- For a plain JSON Schema, it removes the bound names from `properties` and `required`.
- The adapter wraps a JSON Schema so that smoltalk can read it. That wrapper becomes one small function, used by the adapter and by `buildReducedSchema`.

### 4. Tests. Small effort, high impact.

**The approval gate**, in `lib/stdlib/mcp.test.ts`. Every MCP call must raise `mcp::call`. Two places build tools: `_loadMcpToolsForServer` and `toServerState`. For each one, a test calls the tool with no handler and checks that the server's `callTool` never ran. I will check that both tests fail when the ungated `callTool` is passed instead.

The tools in that file are often only a name, such as `{ name: "s__t" }`. The real adapter refuses those, so they get a `serverName` and an `inputSchema`.

**The adapter**, in `lib/runtime/mcpTool.test.ts`:

- The adapter tests from the package move here.
- The four rows of the table above, called through `toolArgumentsFor` as a model's call is.
- A tool with no `required` list.
- `null` is dropped for a plain string, kept for `["string", "null"]`, and kept for a schema zod refuses.
- After `.partial()`, the schema the model sees has no bound parameter, and a call that follows it works.

The bridge's contract test loses its adapter case.

### 5. Publish the package safely. Small effort, required.

- Include `publish.mk` in the MCP makefile. That script compiles the package with the oldest agency-lang it supports and loads the result before it ships. With today's floor of 0.21.0 it refuses the package, because code compiled by 0.21.0 does not load on 0.57.7. The published 0.0.6 is fine: it was compiled by a newer version, and it loads.
- Add `"prepublishOnly": "tsc"`, as the other packages that use the script have.
- Update the comments and the doc that list the packages using it.

### 6. Docs. Small effort.

- `docs/dev/agents/agent-mcp.md`: one row for the new file.
- The guide does not change. Its examples start working for tools with optional parameters.

### 7. Check it. Small effort.

- The typecheck, the lint, the agency-lang unit tests, the MCP package's unit and agency-js tests, the agent's MCP tests, and `make -j siblings`.
- One real run: `agency agent` with a filesystem MCP server, on the published 0.0.6 package. Ask for something that needs a tool with an optional parameter.

## Release order

The owner publishes both.

1. Publish agency-lang. `agency agent` and `std::mcp` users are fixed when they update.
2. Commit the package's release: version 0.0.7, its changelog, and an agency-lang peer range that starts at the version from step 1. No earlier version exports the adapter.
3. Run `make publish NPM_PUBLISH_FLAGS=--dry-run`, then `make publish`. People who call `mcp()` from the package are fixed when they update both.

Nobody is stuck between the two. The old package works with the new agency-lang. The publish script refuses a package whose floor is too old, so step 2 cannot be forgotten.

## Decisions

- **agency-lang owns the adapter.** It then holds a little MCP code: what a tool looks like, and the `server__tool` name. It already has the bridge and the gating. The MCP SDK, the connections and the logins stay in the package.
- **One adapter.** The package imports it, so the two cannot drift apart.
- **Keep `null` when unsure.** A server that refuses a `null` says so, and the model can try again. A `null` that Agency dropped leaves no trace.

## Left out

- **Running the MCP package's agency-js tests in CI.** Its unit tests run there already. I run the agency-js ones by hand for this change.
- **Tools that accept parameters their schema does not list.** Agency refuses those as unknown arguments, as it does today.

## Risks

- **A higher floor for the package.** Someone on an older agency-lang has to update it to install 0.0.7. They can stay on 0.0.6.
- **A kept `null` can change something the model did not mean to change.** A model that writes `assignee: null` to mean "leave it alone" removes the assignee. The approval prompt for `mcp::call` shows the arguments. A policy that always approves the tool removes that check.
- **Two new public names.** `mcpToolToAgencyFunction` and `McpTool` become exports of `agency-lang/runtime`. Once the package uses them, renaming one breaks a published package. The published-packages check would catch that.
- **More arguments count as optional.** The tool gate's markup check looks only at optional parameters, so it now covers MCP tools too. That is wanted, but it is a change.

## Files, largest change first

1. `lib/runtime/mcpTool.ts` and its test (the adapter moves here from `packages/mcp/src/toolAdapter.ts`)
2. `lib/stdlib/mcp.ts`, `mcpBridge.mjs`, `mcpBridge.d.mts`, and their tests
3. `packages/mcp/src/mcp.ts`, `types.ts`, and its tests
4. `lib/runtime/agencyFunction.ts`, `toolInvocation.ts`, `portable.ts`, `promptTestHelpers.ts`
5. `lib/agents/agency-agent/tests/fakeMcpPackage.mjs`
6. `packages/mcp/makefile`, `package.json`, the comments in `packages/publish.mk` and `publish.sh`, and two dev docs
