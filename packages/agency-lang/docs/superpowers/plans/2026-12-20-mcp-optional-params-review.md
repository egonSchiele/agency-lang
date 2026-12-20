# Review: Let a model leave out an MCP tool's optional parameters

Reviewed 2026-12-20 against `de36d0967`.

**Verdict: approve after the fixes below.** The bug is real, the diagnosis is right, and the adapter should move into agency-lang. Four things need to change in the plan first. None of them changes the design.

## Fix before building

### 1. CI does run the MCP package's tests

Step 3 says "CI does not run the package's own tests", and "Left out" lists adding them. Both are wrong. The "Unit tests (sibling packages)" step in `.github/workflows/test.yml` runs `test:run` in every sibling package. In the latest green run on main (50664915043), `packages/mcp` ran 12 test files and 111 tests.

CI does not run the package's agency-js tests (`tests/agency-js`). If that is what the plan meant, say so.

What to change:

- Remove the claim from step 3, and correct the item in "Left out".
- `mcp.integration.test.ts` imports `../src/toolAdapter.js`, which the plan deletes. Update that import in the same pull request, or CI fails.

The move is still worth doing without this reason. It fixes `agency agent` and `std::mcp` with one update instead of two.

### 2. Two kinds of existing tests break, and one of them covers the approval gate

`lib/stdlib/mcp.test.ts` mocks the adapter. Its tools are often only a name:

```ts
ok([{ name: "s__t" }])
```

The real adapter throws on that tool, because it has no `serverName`. The plan says to remove the mock but does not mention the test tools. They need a `serverName` and an `inputSchema`.

The more important one is the test called "gates a connected server's tools". It checks only this:

```ts
expect(bridge.mcpToolToAgencyFunction).toHaveBeenCalledTimes(2);
```

Once the mock is gone, that line goes too, and no test here would notice if `mcp.ts` passed the ungated `callTool` to the adapter. Every MCP call must raise `mcp::call`, so replace the line with a real check: call the tool with no handler, and assert that the server's `callTool` never ran. Do this for both places that build tools, `_loadMcpToolsForServer` and `toServerState`. `mcpGate.test.ts` tests the gate alone, so it does not cover this.

### 3. There is a third copy of the adapter

`mcpShapedTool` in `lib/runtime/promptTestHelpers.ts` is a hand-written copy of the adapter's output. Its comment says it is shaped like what `packages/mcp/src/toolAdapter.ts` makes and that "none of its parameters has a default". Both statements become false: the file is deleted, and its `content` parameter is optional.

Build it with `mcpToolToAgencyFunction` instead. The two tests that use it check that a cut-off call to an MCP tool is refused. They would then test the real shape. They should still pass, because `leavesOutParameter` does not look at `hasDefault`.

Add this file to the plan's file list.

### 4. `.partial()` on an MCP tool is broken today, and the plan's test may hide it

I bound `repo` on a tool with `repo` (required), `limit` and `path`. I used the plan's parameter rules and the same schema wrapper the adapter uses.

| What I checked | Result |
|---|---|
| The schema the model sees after `.partial({ repo: "me/x" })` | Still lists `repo`, and still says it is required |
| The model sends `{ repo: "me/x", limit: 1 }` | `Unknown named argument 'repo'` |
| The model sends `{ limit: 1 }` | Works |

So a model that follows the schema always fails. The cause is `buildReducedSchema` in `agencyFunction.ts`. It removes bound parameters only from a zod schema, and returns a plain JSON Schema unchanged.

This bug is older than the plan. But step 3 adds a test for "a parameter bound with `.partial()`", and a test that sends only `{ limit: 1 }` would pass and suggest that binding works. Choose one:

- **Fix it here (recommended).** Make `buildReducedSchema` drop the bound names from `properties` and `required` when the schema is plain JSON Schema. The change is small. Have the test check the schema the model sees.
- **Leave it out.** Drop that test, and list the bug under "Left out".

## Smaller fixes

### 5. The null check misses older-style schemas

The plan passes zod one property with the schema's `$defs`. Schemas in the draft-07 style keep shared types under `definitions`. I tried both forms on zod 4.4.3 with a property that refers to a plain string:

| What zod is given | Result |
|---|---|
| The property and `$defs` | Throws `Reference not found`, so `null` is kept |
| The property, `$schema`, `$defs` and `definitions` | Correctly says `null` is not allowed |

Pass `$schema` and `definitions` as well. The plan's fallback makes the mistake safe, since the server would refuse the `null`, but it costs the model a round.

The rest of the check behaved as the plan says. It accepts `["string", "null"]`, `anyOf` with null, `$ref` into `$defs`, and an enum containing null. It throws on `if`/`then`.

### 6. The snippet crashes on a tool with no `required` list

`schema.required.includes(name)` throws when `required` is missing. The plan says such a tool has only optional parameters, so it must mean for `ObjectSchema` to be filled in first. `ObjectSchema` is not defined anywhere in the plan. Add the line that builds it, with `properties` defaulting to `{}` and `required` to `[]`.

### 7. State the other side of the `null` decision

The plan argues that a dropped `null` leaves no trace. Keeping one has a cost too. A model that writes `assignee: null` on Linear's `save_issue`, meaning "leave it alone", removes the assignee.

I agree with keeping it. The schema says `null` is a real value, and the `mcp::call` approval shows the arguments. The plan should list this under "Risks", because a policy that always approves the tool removes that check.

### 8. Say why the floor goes up

"The package does not load on 0.57.7" reads as if the published 0.0.6 is broken. It is not: I installed it next to 0.57.7, and both of its entries load. The failure appears only when 0.21.0 compiles the package, as `make publish` would do. I reproduced that error.

The main reason is simpler. The package will import `mcpToolToAgencyFunction` from `agency-lang/runtime`, and no released version exports it.

### 9. Match the other packages' publish setup

The other four packages that use `publish.mk` have `"prepublishOnly": "tsc"`, and `published-packages.md` says each of them does. Add it to the MCP package too.

Also update the header comment in `mcpBridge.mjs`, which lists the adapter among its exports.

## Architecture checks

- **Effort and impact.** High impact, because any MCP tool with an optional parameter fails today unless the model fills in every one. The steps are sized fairly, and none is optional work.
- **A smaller version.** Fixing only `toolAdapter.ts` would be about one file. Every agent user would then have to update the MCP package as well. The move is worth the extra files.
- **Reusing code.** `createTool` also turns a JSON Schema into a function, and the plan is right not to use it. It needs an Agency function as its executor, and it converts the whole schema with zod, so one unsupported keyword would reject the tool.
- **Public API.** `mcpToolToAgencyFunction` and `McpTool` become exports of `agency-lang/runtime`. Once 0.0.7 ships, renaming either breaks a published package. The published-packages check would catch that.
- **New concepts.** `acceptsNull` is one internal field. Users learn nothing new.
- **Handlers.** The design keeps the gate in place, because the adapter still receives the gated `callTool`. Item 2 is about keeping a test on it.
- **Documentation.** One table row is the right amount.

## Tests

The planned list is about the right size. With the changes above it becomes:

1. The moved adapter tests.
2. The four rows of the table, through `toolArgumentsFor`.
3. No `required` list.
4. The three `null` cases.
5. The schema the model sees after `.partial()`, if item 4 is fixed here.
6. An unapproved call never reaches the server, for both places that build tools.

These are unit tests with no server and no model call. I expect them to add well under a second to a CI run of about 13 minutes, which is under 0.2%. I have no usage numbers. My guess is that a few percent of agent sessions use MCP tools, so the cost is justified.

The manual run in step 6 is worth keeping. It is the only check that the released 0.0.6 works with the new agency-lang against a real server.
