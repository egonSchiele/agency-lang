# Agents connecting to agents: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One Agency agent can connect to another over HTTP, get a tool the other agent offers, and call it or chat, with every approval decided on the side that owns the thing being approved.

**Architecture:** The offering program marks two nodes `public`: `tools`, which returns the functions a caller may use, and `chat`. A new handler in `lib/serve/` serves five routes over those nodes and keeps each connection's secret and conversation in a private folder. The calling side gets `connect` and `tool` in a new stdlib module, `std::connect`. `tool` asks the other agent for one tool's description and returns a callable built with `createTool`, whose body sends an HTTP request.

**Tech Stack:** TypeScript (parser, type checker, runtime, `lib/serve/`, CLI), Agency (`stdlib/connect.agency`), vitest, the `agency test` runners.

**Spec:** `docs/superpowers/specs/2026-12-04-agents-connecting-to-agents.md`

**Reviews:** two files beside this one.
- `2026-12-04-agents-connecting-to-agents-architecture-review.md`. Its findings 2 to 7 are applied here. The owner kept the `public` keyword (finding 1).
- `2026-12-04-agents-connecting-to-agents-review.md`. Every finding is applied here. "Review N" below names its numbered findings.

Paths are relative to `packages/agency-lang`.

## Background a builder needs

Read these before starting. Each one is short.

- `docs/dev/hosting/how-hosted-serving-works.md`. This is how `agency serve http` works today. The new handler is a sibling of it.
- `docs/dev/stdlib/agency-function-tools.md`. This is how `learn` builds a callable from a description. `tool` builds one the same way.
- `docs/dev/stdlib/jobs.md`, sections "The token" and "The jobs a run holds". A connection's secret is kept the way a job's token is.
- `docs/dev/runtime/interrupts.md`, sections "Handler verdicts" and "No pause inside handlers".
- The four guide pages on interrupts, handlers, effects, and policies under `docs/site/guide/`.

Five facts about today's code that this plan is built on:

1. **The serve invokers take a function value.** A compiled module exports `__invokeFunctionForServe(fn, namedArgs, invocation)` and `__invokeNodeForServe(nodeName, data, invocation)` (`lib/templates/backends/typescriptGenerator/imports.mustache`). The first takes an `AgencyFunction`, so the handler can run any function the `tools` node returned.
2. **A served function runs one time and cannot pause.** A function whose interrupt nothing settles fails. The served outcome is a success envelope whose value is a failed `Result`, and the failure's message is the text of a `CheckpointError` thrown in `lib/runtime/state/checkpointStore.ts`: "Cannot create checkpoint: no current node id in state stack…". `lib/serve/http/functionFrame.integration.test.ts` pins this. A served node can pause, and it then returns its interrupts and a checkpoint.
3. **A root policy is installed per call.** `InvocationOptions.policy` (`lib/runtime/invocationOptions.ts`) becomes the outermost handler for that run.
4. **A function can be described from the serving process.** `_describeLearnedFunctions` in `lib/stdlib/learnFunctions.ts` turns an `AgencyFunction` into a name, a description, a JSON Schema, parameters, and markers.
5. **A callable is built from a description and a body.** `createTool(definition, executor)` in `lib/runtime/createdTool.ts`. The body is a registered Agency function that takes one record of arguments. `_createLearnedTools` passes `executePrepared.partial({...})` as the body. A created callable carries its own description into a checkpoint and is rebuilt from it by `restoreCreatedTool`.
6. **A node's result is copied on the way out.** `createReturnObject` in `lib/runtime/utils.ts` sends the result through `JSON.stringify` and `JSON.parse` with the native-type replacer and reviver. Each function becomes a reference and is rebuilt from the process's registry (`lib/runtime/revivers/functionRefReviver.ts`). So the handler gets `AgencyFunction`s from the `tools` node, but not the same objects the node returned. Arguments bound with `.partial(...)` survive. The same result has the run's thread as `messages`.
7. **No handler sees another handler's verdict.** `runHandlerChain` in `lib/runtime/interrupts.ts` calls every handler with the interrupt alone and merges the approvals after the walk.

## What gets built, by pull request

| PR | Tasks | After it merges |
| --- | --- | --- |
| 1 | 1 to 4 | A program with `public node tools` can be served with `agency serve agent`. A hand-written HTTP request can connect, list tools, and call one. An interrupt no rule settles is refused. |
| 2 | 5 to 8 | `connect` and `tool` in `std::connect` work from Agency code. Chat works, with the conversation kept on the offering side. The optional callback address works. |
| 3 | 9 and 10 | The owner of the offering agent is asked about a connection or an interrupt that no rule settles. |

This plan, its review, and the spec ride with PR 1.

## Where this plan differs from the spec

The spec was written before this code was read. These points are decided here, and Task 4 edits the spec to match.

1. **PR 1 and PR 2 refuse what no rule settles.** The spec's section 7 has the owner asked while the caller waits. Fact 2 above means a tool call cannot pause the way the spec assumed. So the first two PRs behave as `agency run` does with no approval flags: an interrupt that the program's handlers and the serving policy do not settle is rejected. PR 3 adds asking the owner, and its first task is an experiment that picks the mechanism.
2. **An incoming connection is checked against the serving policy as data.** No run exists when a Connect message arrives, so there is nowhere to raise an interrupt. The handler builds a record with the name `std::incomingConnection` and the caller as its data, and checks it with `checkPolicyExplicit` (`lib/runtime/policy.ts`). A rule approves or rejects it by the caller's name, address, or `verified` flag. It is declared as an effect in `std::connect` so `agency effects` lists it and a policy file can name it. It is never raised, and no `handle` block ever sees it. The effect's doc comment and the dev doc both say so.
3. **The handler keeps no paused runs in PR 1 and PR 2.** This follows from point 1.
4. **Chat history is passed in as starting messages.** A new `InvocationOptions.messages` seeds the run's first thread at the spot where `agency run --messages` seeds it today (`lib/runtime/node.ts`, near line 475). `RunNodeArgs.messages` is a different thing: it only reaches the `onAgentStart` hook, and it is left alone. Task 7 adds the option (Review 3).
5. **A connection holds no tool descriptions.** The spec has `connect` fetch every tool's description. Here `connect` fetches only names and descriptions for `Connection.offered`, and `tool` asks the other agent for the one description it needs. A trace writes a checkpoint at every step, and the full list would be in each one.
6. **The wire format is its own type, with a version.** Two connected agents can run different versions of agency-lang. The messages are defined in one file and share no type with the runtime.
7. **`connect` takes no `callLimit`.** A call waits ten minutes, a named constant.
8. **A served function's interrupt that nobody answered is rejected.** Today it fails with the text of a `CheckpointError` about a different mistake. Task 3 makes the runtime reject it, which is what `agency run` does with no approval flags. The function then gets an ordinary rejection, and its failure carries the `rejected` flag that every rejected interrupt's failure has (`lib/runtime/result.ts`). The handler reads that flag (Review 2, and the owner's decision of 2026-12-04). This is the one change to the interrupt runtime in PR 1.
9. **The compiler writes the public node names into the compiled module.** `createAgentHandler` reads them from the module it loads. A TypeScript app has only the compiled file, and a list it typed by hand would let it serve a node that has no `public` in front (Review 1).

## Global Constraints

- Use types, not interfaces. Use objects, not maps. Use arrays, not sets.
- No dynamic imports. The codebase has one exception, for loading a compiled file whose path is known only at run time, and Task 3 keeps it at one.
- Text and data from the other agent are untrusted input on both sides. Check them against a schema before use, and never let them throw.
- No mutable state in a TypeScript module variable. Per-run state goes on the run's context. Per-server state belongs to the handler value that `createAgentHandler` returns.
- Every platform call goes through the host. The exceptions are `lib/host/node/` and `lib/cli/`.
- Name every number with a constant: `PROTOCOL_VERSION = 1`, `CONNECTION_SECRET_BYTES = 16`, `CALL_LIMIT_MS = 600000`, `DEFAULT_AGENT_PORT = 8700`.
- A connection id is `conn-` and twelve hex digits, and matches `^conn-[0-9a-f]{12}$`. An id that does not match is never used as a path.
- Connections live in `<agency home>/connections/<id>/`, made with `host.files.privateDir` (mode `0700`).
- A connection's secret is never an Agency value, never in a `Connection`, never in a log line, and never in an interrupt's data.
- The caller is never sent an interrupt, an interrupt's data, a checkpoint, or an error's detail. A failure carries one sentence.
- Only `tools` and `chat` may be `public`.
- Every request and reply shape is a zod schema in `lib/serve/agent/messages.ts`. That file imports no runtime type. Both sides import it.
- Do not hand-edit `docs/site/`. `make` regenerates the stdlib pages. Do not edit `CHANGELOG.md`.
- Do not run `agency fmt -i` on a file this plan did not add.
- Run tests with their output saved to a file. Run only the tests that cover the files a task changed.

## Review Focus

These are the conditions the spec implies and a builder is most likely to miss. Each has a test in the task named.

1. **A caller names a function the program has but `tools` did not return.** It must be refused. Task 3.
2. **A caller sends a valid secret with a different connection's id.** It must be refused, and the refusal must read the same as an unknown id. Task 2.
3. **A checkpoint is edited to hold another connection's id.** The run must not be able to use that connection. Task 6.
4. **`tools` returns something that is not a function, or two functions with one name, or a function named `chat`.** The offering side logs a clear message, and the caller gets one sentence. Task 3.
5. **The other side is not an Agency agent, speaks a newer version, or answers with a body that is not the expected shape.** `connect` and `tool` must return a failure and must not throw. Tasks 5 and 6.
6. **The `tools` or `chat` node itself raises an interrupt nothing settles.** A node pauses and returns a checkpoint. The handler must drop it and reply with one sentence. Tasks 3 and 7.
7. **Two Chat messages arrive at once on one connection.** The second must be refused, so a turn is never lost. Task 7.

---

## PR 1: the offering side

### Task 1: the `public` modifier on a node

**Files:**
- Modify: `lib/parsers/parsers.ts` (`NODE_MODIFIER_KEYWORDS` near line 1429, `graphNodeParser` near line 7816)
- Modify: `lib/types/graphNode.ts`
- Modify: `lib/backends/agencyGenerator.ts` (the node prefix near line 1996)
- Modify: `lib/symbolTable.ts` (the node symbol near line 460)
- Create: `lib/typeChecker/publicNodes.ts`
- Modify: `lib/typeChecker/checker.ts` to call it
- Modify: `lib/templates/backends/typescriptGenerator/imports.mustache` and the builder code that fills it
- Test: `lib/parsers/publicNode.test.ts`, `lib/typeChecker/publicNodes.test.ts`, `lib/backends/agencyGenerator.test.ts`, and a compile test beside the builder's tests

**Interfaces:**
- Produces: `GraphNodeDefinition.public?: boolean`. A node symbol with `public: boolean`. Diagnostics `publicNodeName` and `publicNodeParams`. Every compiled module exports `__publicNodes: string[]`, the names of its public nodes, next to the serve invokers. Edit the `.mustache` file and run `pnpm run templates`. Do not edit the generated `.ts` file.

`docs/dev/contributing/adding-features.md` and `docs/dev/language/reserved-names.md` cover what a new keyword touches. `graphNodeParser` reads `export` with its own small parser today. Replace that with a loop over `NODE_MODIFIER_KEYWORDS`, the way the function parser loops over `FUNCTION_MODIFIER_KEYWORDS`, so `export public node` and `public export node` both parse.

`public` is a modifier only in front of `node`. Do not add it to the reserved words list near `lib/parsers/parsers.ts:272`. A program that has a variable named `public` today must still compile. If the parser cannot tell the two apart without reserving the word, stop and report it.

- [ ] **Step 1: Write the failing parser tests**

```ts
it("parses public on a node", () => {
  const result = parseAgency("public node tools(caller: Caller) {\n  return []\n}\n", {});
  expect(result.success).toBe(true);
  const node = result.result.nodes.find((n) => n.type === "graphNode");
  expect(node.public).toBe(true);
  expect(node.exported).toBeFalsy();
});

it("leaves public unset on an ordinary node", () => {
  const result = parseAgency("node tools() {\n  return []\n}\n", {});
  const node = result.result.nodes.find((n) => n.type === "graphNode");
  expect(node.public).toBeFalsy();
});

it("still parses a variable named public", () => {
  const result = parseAgency("node main() {\n  const public = 1\n  return public\n}\n", {});
  expect(result.success).toBe(true);
});

it("still parses a variable named publicKey", () => {
  const result = parseAgency("node main() {\n  const publicKey = 1\n  return publicKey\n}\n", {});
  expect(result.success).toBe(true);
});
```

`parseAgency` returns a result and does not throw. Copy the exact call shape from a neighboring parser test.

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm test:run lib/parsers/publicNode.test.ts`, with the output saved to a file in your scratch folder.
Expected: the first test fails, because `public` is not a modifier.

- [ ] **Step 3: Add the modifier to the parser, the AST type, and the symbol table**

- [ ] **Step 4: Write the failing type checker tests**

Each test type-checks a small program and reads the diagnostics.

```agency
// publicNodeName: reported on `status`
public node status(caller: Caller) {
  return "ok"
}
```

```agency
// publicNodeParams: reported, tools takes exactly (caller: Caller)
public node tools() {
  return []
}
```

```agency
// publicNodeParams: reported, chat takes exactly (caller: Caller, message: string)
public node chat(message: string) {
  return message
}
```

```agency
// no diagnostic
import { Caller } from "std::connect"

public node tools(caller: Caller) {
  return []
}

public node chat(caller: Caller, message: string) {
  return message
}
```

The messages:
- `publicNodeName`: "Only nodes named `tools` and `chat` can be public."
- `publicNodeParams`: "A public `tools` node takes one parameter, `caller: Caller`." and "A public `chat` node takes two parameters, `caller: Caller` and `message: string`."

The last program needs `std::connect` to exist. Task 2 creates it with the `Caller` type. Until then, write that test with a local `type Caller = { name: string; verified: boolean; address: string; callback: string | null }` and check the parameter's type by name.

- [ ] **Step 5: Implement `checkPublicNodes` in `lib/typeChecker/publicNodes.ts`**

Follow the shape of `lib/typeChecker/conflictingMarkers.ts`, and register the two diagnostics where that file's are registered.

- [ ] **Step 6: Make the formatter print the modifier**

Test: formatting `public node tools(caller: Caller) {\n  return []\n}\n` returns the same text.

- [ ] **Step 7: Write the failing compile tests, then make the compiler export `__publicNodes`**
  - A program with `public node tools` and `public node chat` compiles to a module whose `__publicNodes` is `["tools", "chat"]`.
  - A program with a plain `node tools` compiles to a module whose `__publicNodes` is `[]`.

  This changes every compiled file by one line, so the generated fixtures change. Rebuild them with `make fixtures` and commit them with this task.

- [ ] **Step 8: Run the tests for the files this task changed, then `pnpm run typecheck` and `pnpm run lint:structure`**

- [ ] **Step 9: Commit**

### Task 2: the messages and the connection store

**Files:**
- Create: `stdlib/connect.agency` with the types and effects only
- Create: `lib/serve/agent/messages.ts`
- Create: `lib/serve/agent/connectionStore.ts`
- Modify: `lib/serve/http/auth.ts` to export `constantTimeStringEqual`
- Modify: `docs/site/.vitepress/config.mts` to link the new stdlib page
- Test: `lib/serve/agent/messages.test.ts`, `lib/serve/agent/connectionStore.test.ts`

**Interfaces:**
- Produces, in `stdlib/connect.agency`:

```agency
export type Caller = {
  name: string;
  verified: boolean;
  address: string;
  callback: string | null
}

@always(address)
effect std::connect {
  address: string;
  name: string;
  callback: string | null
}

@always(address, tool)
effect std::agentCall {
  address: string;
  tool: string;
  args: Record<string, any>
}

effect std::incomingConnection {
  name: string;
  verified: boolean;
  address: string;
  callback: string | null
}
```

  None of the three goes in `stdlib/effectSets.agency`. The doc comment on `std::incomingConnection` says: "Checked against the serving policy when another agent asks to connect. It is never raised, so a handler cannot answer it."

- Produces, in `messages.ts`:

```ts
export const PROTOCOL_VERSION = 1;

export const callerSchema: z.ZodType<Caller>;
export type Caller = { name: string; verified: boolean; address: string; callback: string | null };

export const connectRequestSchema;   // { name: string, key?: string, callback?: string }
export const connectReplySchema;     // { agency: number, id: string, secret: string }
export const listReplySchema;        // { offered: { name: string, description: string }[], chat: boolean }
export const wireToolSchema;         // one tool's full description, see below
export const callRequestSchema;      // { args: Record<string, unknown> }
export const callReplySchema;        // { success: true, value: unknown } | { success: false, error: string }
export const chatRequestSchema;      // { message: string }, strict: any other field is refused
export const errorReplySchema;       // { error: string }

export function toWireTool(definition: CreatedToolDefinition): WireTool;
export function fromWireTool(tool: WireTool): CreatedToolDefinition;
```

  `wireToolSchema` lists its own fields: the name, the description, the JSON Schema of the parameters, each parameter's name and whether it has a default or is variadic, and the `destructive` and `idempotent` markers. It carries those fields and no others. `toWireTool` and `fromWireTool` are the only two places that know both shapes. A field added to `CreatedToolDefinition` later does not reach the wire unless someone adds it here.

  The TypeScript `Caller` is the type inferred from `callerSchema`. The Agency `Caller` in `stdlib/connect.agency` has the same four fields. The Task 3 fixture reads all four, so a field renamed on one side fails a test.

- Produces, in `connectionStore.ts`:

```ts
export type StoredConnection = {
  id: string;
  secretHash: string;
  caller: Caller;
  createdAt: number;
  messages: MessageJSON[];
};

export type ConnectionStore = {
  create(caller: Caller): Promise<{ id: string; secret: string }>;
  /** The connection, or null when the id is unknown or the secret is wrong. */
  open(id: string, secret: string): Promise<StoredConnection | null>;
  saveMessages(id: string, messages: MessageJSON[]): Promise<void>;
};

export function isConnectionId(text: string): boolean;
export function fileConnectionStore(host: Host): ConnectionStore;
```

The store keeps a hash of the secret, not the secret. `open` compares hashes with `constantTimeStringEqual`. Each connection is one file, `<agency home>/connections/<id>/connection.json`, written whole to a sibling file and renamed. `lib/runtime/jobs/jobRecord.ts` writes a job's record that way. Call its write function if it is not tied to the job's schema. Otherwise the store has its own.

- [ ] **Step 1: Write the failing tests for the messages**
  - `fromWireTool(toWireTool(definition))` equals `definition` for a definition with two parameters, one with a default.
  - `wireToolSchema` refuses a tool with no name, and one whose parameter schema is not an object.
  - `chatRequestSchema` refuses `{ message: "hi", messages: [] }`.
- [ ] **Step 2: Write the failing tests for the store**, with a `memoryHost`:
  - `create` returns an id that matches `^conn-[0-9a-f]{12}$` and a secret of 32 hex characters.
  - `open` with the right id and secret returns the connection with the caller it was created with.
  - `open` with a wrong secret returns null. `open` with an unknown id returns null. `open` with one connection's id and another's secret returns null. (Review Focus 2.)
  - `open("../../x", secret)` returns null and reads no file.
  - The stored file does not contain the secret's text.
  - `saveMessages` then `open` returns the saved messages.
- [ ] **Step 3: Run them and see them fail**
- [ ] **Step 4: Implement the messages and the store**
- [ ] **Step 5: Write `stdlib/connect.agency`** with a module doc comment that says what the module is for and shows the example from the spec's first section. Run `make`.
- [ ] **Step 6: Run this task's tests, `pnpm run typecheck`, and `pnpm run lint:structure`**
- [ ] **Step 7: Commit**

### Task 3: the handler, with Connect, List, Describe, and Call

**Files:**
- Create: `lib/serve/agent/agentHandler.ts`
- Create: `lib/serve/agent/offeredTools.ts`
- Create: `lib/serve/agent/createAgentHandler.ts`
- Create: `lib/serve/loadCompiledModule.ts`, and modify `lib/serve/createServeHandler.ts` to call it
- Modify: the place in the runtime where a served function's unanswered interrupt reaches checkpoint creation, and `lib/serve/http/functionFrame.integration.test.ts`
- Modify: `lib/serve/public.ts` to export `createAgentHandler`
- Test: `lib/serve/agent/agentHandler.integration.test.ts`, with a fixture program beside it

**Interfaces:**
- Consumes: the schemas and `ConnectionStore` from Task 2. `__invokeNodeForServe` and `__invokeFunctionForServe` from the compiled module. `_describeLearnedFunctions` from `lib/stdlib/learnFunctions.ts`. `checkPolicyExplicit` from `lib/runtime/policy.ts`.
- Produces:

```ts
export type AgentHandlerOptions = {
  /** The serving policy. It checks incoming connections and is the root
   *  policy of every run the handler starts. */
  policy: Policy;
  /** One key per known caller, by name. A caller that sends its key is verified. */
  keys?: Record<string, string>;
  store?: ConnectionStore;
  version?: string;
};

export type AgentRequest = {
  method: string;
  path: string;
  body: unknown;
  /** The connection id and secret, from the request's headers. */
  connection?: { id: string; secret: string };
  /** Where the request came from. An app behind a reverse proxy must pass
   *  the caller's own address here. If it passes the proxy's, a policy
   *  rule that matches on `address` matches the proxy. */
  address: string;
};

// lib/serve/loadCompiledModule.ts
/** Loads a compiled Agency program and checks that it is one. The one
 *  place in the codebase that imports a path known only at run time. */
export function loadCompiledModule(
  compiledPath: string,
  version: string,
): Promise<Record<string, unknown>>;

export function createAgentHandler(
  compiledPath: string,
  options: AgentHandlerOptions,
): Promise<(request: AgentRequest) => Promise<{ status: number; body: unknown }>>;
```

The routes:

| Message | Request | Reply on success |
| --- | --- | --- |
| Connect | `POST /connect` | `connectReplySchema`, with `agency: PROTOCOL_VERSION` |
| List | `GET /tools` | `listReplySchema` |
| Describe | `GET /tools/<name>` | `wireToolSchema` |
| Call | `POST /call/<tool>` | `callReplySchema` |

Every route but Connect reads the connection from two headers, `X-Agency-Connection` and `Authorization: Bearer <secret>`.

How each message is handled:

- **Connect.** Build the `Caller`. `verified` is true when `Object.hasOwn(keys, name)` is true, the value is a string, and it equals the `key` sent, compared with `constantTimeStringEqual`. The caller picks `name`, and a plain `keys[name]` would find `Object`'s own members for a name such as `constructor` (Review 8). Then check the connection against the policy with `checkPolicyExplicit`. Its interrupt argument is `{ effect: "std::incomingConnection", message: "<name> wants to connect.", data: caller, origin: "" }`, and its `dirs` argument is the one the handler gives every run. Approve creates the connection. Reject, and no matching rule, both return 403 with `{ error: "The agent declined the connection." }`.

  A `"*"` rule in the policy matches this check, as it matches any effect. A serving policy of `{ "*": [{ "action": "approve" }] }` approves a connection from anyone. The handler does not special-case this (Review 7).
- **List.** Open the connection. Run the `tools` node with the caller through `__invokeNodeForServe`, with the policy in its `InvocationOptions`. Check the returned value with `checkOffered`. Reply with each function's name and description, and whether the program has a public `chat` node.
- **Describe.** Open the connection, run `tools`, check the value, find the function by name, and reply with `toWireTool` of its description. The name `chat` replies with a fixed description that has one string parameter, `message`, when the program has a public `chat` node.
- **Call.** Open the connection, run `tools`, check the value, and find the function by name. Run it through `__invokeFunctionForServe` with the arguments and the policy. The outcome becomes a `callReplySchema` reply in one of three ways:
  - A plain value becomes `{ success: true, value }`.
  - A failed `Result`, which arrives as `{ __type: "resultType", success: false, error }`, becomes `{ success: false, error }` with the tool's own message.
  - A failed `Result` whose `rejected` flag is true becomes `{ success: false, error: "The call needed an approval that nobody gave." }`. The handler does not send the rejection's own message, which can name the effect.

**When `tools` itself pauses.** `tools` is a node, and a node whose interrupt nothing settles returns its interrupts and a checkpoint. List, Describe, and Call treat that as a failed tool list: reply 500 with `{ error: "This agent's tool list could not be read." }`, log the effect's name, and drop the checkpoint (Review 6).

**Rejecting what nobody answered.** Today a served function whose interrupt nobody answered fails inside checkpoint creation, with a message about calling a function from the global namespace. Change that for a served function run: when the handler chain ends with no approval and no rejection, and the run is a served function with no node to pause at, the interrupt is rejected. The function sees what it sees for any rejected interrupt, and its failure has `rejected: true`.

Three rules for this change:

1. The rejection happens after the whole chain has run, at the point where the runtime would otherwise try to pause. It is not a handler. A handler that rejected everything would also overrule the program's own approvals, because a reject beats an approve.
2. It applies to a served function run only. A program that raises an interrupt from top-level code still gets today's message, which tells its author how to fix it.
3. Nothing else about the chain changes. An approval from the program's handlers or the policy still approves, and a reject still rejects.

Read `docs/dev/runtime/interrupts.md` before touching this. `lib/serve/http/functionFrame.integration.test.ts` pins the old text for `agency serve http`. Update it: the served function's value is now a failed `Result` with `rejected: true`.

A tool can catch a rejection and return something else. `env()` reads a rejected variable as unset, for example. Such a tool returns its own value, and the caller gets that value. This is the same as when a policy rule rejects.

`offeredTools.ts` holds the checks on what `tools` returned:

```ts
/** The functions a `tools` node returned, or the reason they cannot be offered. */
export function checkOffered(value: unknown): { tools: AgencyFunction[] } | { problem: string };
```

It reports a problem when the value is not an array, when an entry is not an `AgencyFunction`, when two entries have one name, and when an entry is named `chat`.

- [ ] **Step 1: Write the fixture program** `lib/serve/agent/fixtures/offering.agency`:

```agency
import { Caller } from "std::connect"

def greet(name: string): string {
  """
  Greet someone by name.
  """
  return "Hello, " + name
}

def secretNote(): string {
  """
  Return a note only a known caller may read.
  """
  return "the note"
}

def needsApproval(): string {
  """
  Raise an interrupt, and return "done" when it is approved.
  """
  raise app::confirm("proceed?")
  return "done"
}

def noWorkouts(): Result<string> {
  """
  Always fail, the way a tool with nothing to return does.
  """
  return failure("no workouts")
}

def offered(caller: Caller): any[] {
  if (caller.address == "" || caller.callback == "refuse") {
    return []
  }
  if (caller.verified && caller.name == "perry") {
    return [greet, secretNote, needsApproval]
  }
  if (caller.name == "bound") {
    return [greet.partial(name: "Ada")]
  }
  return [greet, noWorkouts]
}

public node tools(caller: Caller) {
  return offered(caller)
}
```

Check that it parses and type-checks with `pnpm run ast` and the type checker before writing the tests.

- [ ] **Step 2: Write the failing tests.** Model the setup on `lib/serve/http/functionFrame.integration.test.ts`, which compiles a fixture and builds a handler. The policy for these tests approves `std::incomingConnection` for every caller.

  - Connect returns `agency: 1`, an id, and a secret.
  - Connect is refused with 403 when the policy has a reject rule for the caller's name, and when the policy has no rule for `std::incomingConnection`.
  - Connect with `name: "constructor"` and any key gives a caller with `verified: false`.
  - Under the policy `{ "*": [{ "action": "approve" }] }`, Connect succeeds for any caller. This pins the wildcard's reach.
  - List for an unverified caller returns two entries, `greet` and `noWorkouts`, each with its description, and `chat: false`.
  - Call `noWorkouts` returns `{ success: false, error: "no workouts" }`.
  - For the caller named `bound`, Call `greet` with no arguments returns "Hello, Ada". The bound argument survived the copy in fact 6.
  - A fixture whose `tools` node raises `app::confirm` before it returns, under a policy with no rule for that effect, makes List return the 500 above. The reply contains neither "checkpoint" nor "app::confirm". (Review Focus 6.)
  - `createAgentHandler` on a compiled program with a plain `node tools` fails with "This program has no public `tools` node."
  - List for `perry` with the right key returns three entries.
  - List for a caller that connected with `callback: "refuse"` returns none.
  - Describe `greet` returns a tool whose parameter schema has a `name` property.
  - Describe `secretNote` as an unverified caller returns 404 with `{ error: "This agent does not offer a tool named secretNote." }`.
  - List with no connection headers, with a wrong secret, and with an unknown id each return 401 with the same body.
  - Call `greet` with `{ args: { name: "Ada" } }` returns `{ success: true, value: "Hello, Ada" }`.
  - Call `secretNote` as an unverified caller returns the same 404 as Describe. (Review Focus 1.)
  - Call `needsApproval` as `perry` under a policy with an approve rule for `app::confirm` returns "done".
  - Call `needsApproval` as `perry` under a policy with no rule for `app::confirm` returns `{ success: false, error: "The call needed an approval that nobody gave." }`. The reply contains neither "checkpoint" nor "app::confirm".
  - Call `needsApproval` as `perry` under a policy with a reject rule for `app::confirm` returns the same reply.
  - A fixture tool that wraps the same raise in `handle { ... } with approve` returns "done" under a policy with no rule for the effect. The new rejection must not overrule the program's own approval.
  - A second fixture whose `tools` returns `[greet, greet]`, one that returns `"greet"`, and one that returns a function named `chat` each make List return 500 with `{ error: "This agent's tool list could not be read." }`. The problem's full text goes to the handler's logger. (Review Focus 4.)

- [ ] **Step 3: Run them and see them fail**
- [ ] **Step 4: Implement `checkOffered`, the handler, and `createAgentHandler`**

Move the import and the "is this a compiled Agency program" check out of `createServeHandler` into `loadCompiledModule`, and have both handlers call it. The eslint exception moves with it, so the codebase still has one (Review 13).

`createAgentHandler` reads `__publicNodes` from the loaded module. It fails with "This program has no public `tools` node." when the list lacks `tools`, and with a recompile hint when the module has no `__publicNodes` at all. It takes no module id: it discovers no exports, because every function it runs comes from the `tools` node.

- [ ] **Step 5: Run the tests, `pnpm run typecheck`, and `pnpm run lint:structure`**
- [ ] **Step 6: Commit**

### Task 4: `agency serve agent`, the dev doc, and the spec edits

**Files:**
- Modify: `lib/cli/serve.ts`, `scripts/agency.ts` (the `serve` command near line 3022)
- Create: `docs/dev/hosting/agent-connections.md`
- Modify: `CLAUDE.md` in this package, one line for the new doc
- Modify: `docs/site/cli/serve.md`
- Modify: the spec
- Test: `lib/cli/serveAgent.spawn.test.ts`

**Interfaces:**
- Produces: `agency serve agent <file> [--port <n>] [--host <address>] [--policy <file>] [--keys <file>]`.

`serveHttp` in `lib/cli/serve.ts` is the model: compile, collect metadata, build the handler, and start a listener with `makeGuardedRequestListener` from `lib/serve/http/security.ts`. `--policy` takes the same file `agency run --policy` takes. The port defaults to `DEFAULT_AGENT_PORT`. The host defaults to loopback.

`--keys` is a JSON file of `{ "<name>": "<key>" }`. `agency serve http` has `--api-key` for one key that every caller shares. The keys file is the same idea with a name on each key, and `docs/site/cli/serve.md` introduces it that way.

`enforceNoKeyOnNonLoopback` refuses to start an HTTP server on a non-loopback address with no API key. The agent server has no single API key, and each connection's secret does that job. So `serve agent` does not call it. It prints one line at startup when the address is not loopback: "Listening on <address>. Any machine that can reach this address can ask to connect."

- [ ] **Step 1: Write the failing test.** Use `startCli` from `lib/cli/spawnTestHelpers.ts`. Start `agency serve agent` on the Task 3 fixture with a policy file that approves `std::incomingConnection`, send Connect and then Call `greet` with `fetch`, and expect "Hello, Ada". Stop the server through the handle the test started it with.
- [ ] **Step 2: Run it and see it fail**
- [ ] **Step 3: Implement the command**
- [ ] **Step 4: Write `docs/dev/hosting/agent-connections.md`.** It states mechanism and rules only. It covers:
  - The `public` modifier and its two names.
  - The messages, and the rule that the wire format lives in `messages.ts` and shares no type with the runtime.
  - Where a connection is stored, and why only a hash of the secret is kept.
  - Why Describe and Call run `tools` again.
  - Why the caller never sees an interrupt.
  - What happens to an interrupt no rule settles.
  - That `std::incomingConnection` is checked as data and is never raised.
  - That a `"*"` approve rule in the serving policy also approves every connection. `docs/site/cli/serve.md` says this in one sentence too.
  - That a served function's interrupt nobody answered is rejected, and where.
  - That each message is a fresh run.
- [ ] **Step 5: Edit the spec** so it matches every point in "Where this plan differs from the spec", not only the first. Move "the owner is asked" to a section named "Later: asking the owner".
- [ ] **Step 6: Run the test, `pnpm run typecheck`, `pnpm run lint:structure`, and prettier on the TypeScript files this PR added or changed**
- [ ] **Step 7: Check the PR's diff against `docs/dev/contributing/anti-patterns.md`**
- [ ] **Step 8: Commit, push, and open PR 1**

---

## PR 2: the calling side, and chat

### Task 5: `connect`

**Files:**
- Create: `lib/stdlib/connect.ts`
- Create: `lib/runtime/connections/heldConnections.ts`
- Modify: `stdlib/connect.agency`
- Modify: `lib/runtime/state/context.ts`, `lib/runtime/state/checkpointStore.ts`, `lib/runtime/state/schemas.ts`
- Test: `lib/stdlib/connect.test.ts`, `lib/runtime/connections/heldConnections.test.ts`, `tests/agency/connect.agency`

**Interfaces:**
- Produces, in `stdlib/connect.agency`:

```agency
export type OfferedTool = {
  name: string;
  description: string
}

export type Connection = {
  address: string;
  id: string;
  offered: OfferedTool[]
}

export def connect(
  address: string,
  name: string = "",
  key: string = "",
  callback: string = "",
): Result<Connection>
```

  Before adding `OfferedTool`, check what `describe` in `std::agency` returns for a module's exports. If it already has a type with a name and a description, use that type.

- Produces, in `heldConnections.ts`:

```ts
export type HeldConnection = { id: string; address: string; secret: string };

export const heldConnectionSchema: z.ZodType<HeldConnection>;
export function mergeHeldConnections(
  current: HeldConnection[],
  saved: HeldConnection[] | undefined,
): HeldConnection[];
```

`heldConnections` is a field on `RuntimeContext` beside `heldJobs`, saved in every checkpoint and listed in `checkpointSchema`, which drops any key it does not list. The reasons are the ones `docs/dev/stdlib/jobs.md` gives for held jobs: every branch of a run shares the context, and a resume in another process needs the list back. A front-end that runs each turn of a session as a resumed run, as Perry does, would lose every connection at the end of a turn without this. On a restore, the run keeps the connections it holds and adds the checkpoint's.

A held connection is three short strings. It holds no tool descriptions.

`connect` in Agency does three things in order: raises `std::connect` with the address, the name, and the callback, then calls `_connect`, then returns the `Connection`. The key is not in the interrupt's data. `_connect` in `lib/stdlib/connect.ts` sends Connect, checks the reply against `connectReplySchema`, sends List, puts a `HeldConnection` on the run, and returns the plain `Connection`. When `callback` is `""`, `_connect` leaves the field out of the Connect request, so the offering side sees `null`.

Requests go through the host's network part, the way `lib/stdlib/http.ts` sends them. Read `docs/dev/stdlib/http-timeout.md` first: a timeout is a failure, and a cancel is not.

The failures, each one sentence:

| Condition | Failure message |
| --- | --- |
| The address is not an `http://` or `https://` URL | "`<address>` is not a web address." |
| Nothing answers | "Could not reach an agent at `<address>`." |
| The reply is not the Connect reply shape | "`<address>` is not an Agency agent." |
| The reply's `agency` number is above `PROTOCOL_VERSION` | "The agent at `<address>` speaks a newer version of the agent protocol." |
| 403 | "The agent at `<address>` declined the connection." |

- [ ] **Step 1: Write the failing unit tests** for `_connect` with a `memoryHost` whose network part is scripted: one test per row of the table, one for a successful connect that checks the held connection has the secret and the returned `Connection` does not, and one where the List reply is malformed. None may throw. (Review Focus 5.)
- [ ] **Step 2: Write the failing tests for `mergeHeldConnections`**: a connection in both keeps one entry, one only in the checkpoint is added, and an entry whose id fails `isConnectionId` is dropped.
- [ ] **Step 3: Write `tests/agency/connect.agency`** with these cases, run with `--check-capabilities`:
  - A handler that rejects `std::connect` makes `connect` return a rejected failure, and no request is sent. This is the test that the approval cannot be skipped.
  - `connect("not a url")` returns the first failure in the table without raising.
- [ ] **Step 4: Run them and see them fail**
- [ ] **Step 5: Implement**
- [ ] **Step 6: Run the tests, `make`, `pnpm run typecheck`, and `pnpm run lint:structure`**
- [ ] **Step 7: Commit**

### Task 6: `tool`

**Files:**
- Modify: `stdlib/connect.agency`, `lib/stdlib/connect.ts`
- Test: `lib/stdlib/connect.test.ts`, `tests/agency-js/agent-connect/` (a new folder, modeled on `tests/agency-js/serve-policy`)

**Interfaces:**
- Consumes: `HeldConnection` from Task 5. `fromWireTool` and `wireToolSchema` from Task 2. `createTool` from `lib/runtime/createdTool.ts`. `createAgentHandler` from Task 3, for the end-to-end test.
- Produces:

```agency
export def tool(connection: Connection, name: string): Result<any>

/** Internal. The body of every callable `tool` returns. */
export def _callAgentTool(connectionId: string, toolName: string, args: Record<string, any>): Result<any>
```

`tool` finds the held connection by the `Connection`'s id, sends Describe for the name, checks the reply, and returns `createTool(fromWireTool(reply), _callAgentTool.partial({ connectionId, toolName }))`. This is the shape `_createLearnedTools` uses. `tool` raises no effect of its own: it reads a description, as `connect` already did for the list.

The other agent wrote the Describe reply, so `tool` checks three things before it builds anything (Review 5):

1. The reply passes `wireToolSchema`.
2. The reply's name equals the name the program asked for. An agent asked for `getWorkouts` must not be able to hand back a tool named `read`.
3. The name passes the tool-name rule `_createLearnedTools` applies: the same characters, and at most `MAX_TOOL_NAME_LEN` long. Call that check. Do not write a second one.

`createTool` throws when the parameter schema is not an object, and `validateForLLM` can throw too. `tool` catches both and returns a failure. A failed check and a caught throw give the same message, the third row of the table below.

**The address always comes from the held connection** (Review 10). `tool` and `_callAgentTool` use the `Connection` value and the bound arguments only for the connection's id. The address in the `std::agentCall` interrupt, and the address the request goes to, are both the held connection's. A `Connection` value and a callable's bound arguments are in the checkpoint, and a checkpoint can be edited.

`_callAgentTool` raises `std::agentCall` with the held address, the tool's name, and the arguments, then sends Call and waits up to `CALL_LIMIT_MS`. For the name `chat` it sends Chat, which Task 7 builds on the offering side.

The failures:

| Condition | Failure message |
| --- | --- |
| The run does not hold the connection | "This run is not connected to `<address>`." |
| Describe returns 404 | "The agent at `<address>` does not offer a tool named `<name>`." |
| Describe's reply is not a tool | "The agent at `<address>` sent a tool description this version cannot read." |
| The call's time limit passes | "The agent at `<address>` did not answer within 10 minutes." |
| The reply is `{ success: false, error }` | the `error` text |

- [ ] **Step 1: Write the failing unit tests**, with a scripted network:
  - One per row of the table.
  - A returned callable has the description and the parameter schema the other side sent.
  - Asked for `getWorkouts`, a reply named `read` gives the third failure.
  - A reply whose parameter schema is `{ "type": "string" }` gives the third failure, and `tool` does not throw.
  - A reply whose name is 200 characters long gives the third failure.
- [ ] **Step 2: Write the end-to-end test in `tests/agency-js/agent-connect/`.** The TypeScript driver builds a handler with `createAgentHandler` on the Task 3 fixture, starts it on a free loopback port, and runs a calling program:

```agency
import { connect, tool } from "std::connect"

node main(address: string) {
  const other = connect(address, name: "tester")?
  const greet = tool(other, "greet")?
  return greet(name: "Ada")
}
```

  The cases:
  - Under a policy that approves `std::connect` and `std::agentCall`, `main` returns "Hello, Ada".
  - `tool(other, "nope")?` makes `main` return the second failure in the table.
  - A handler in the calling program that rejects `std::agentCall` makes the call a rejected failure, and the offering side receives no Call request.
  - The calling program pauses on an unrelated interrupt after `connect`, and the driver resumes it from the checkpoint in the same process. `tool` and the call still work.
  - The calling program connects as `perry` with the key, so three tools are offered. It gets only `greet` with `tool`, then pauses. The checkpoint contains `greet`'s description, because a created callable carries its own. It does not contain `secretNote`'s description. The held connection's entry in the checkpoint has exactly `id`, `address`, and `secret`. (Review 11.)
  - The driver edits the checkpoint so the `Connection` value's id is another connection's id, one this run does not hold. `tool` returns the first failure in the table. (Review Focus 3.)
  - The driver edits the checkpoint so the `Connection` value's `address` is a different address and its `id` is unchanged. The `std::agentCall` interrupt's data shows the held address, and the request goes to the held address.
  - The callable is passed to `llm` with a scripted model client that calls it, and the tool result the model receives is "Hello, Ada".
- [ ] **Step 3: Run them and see them fail**
- [ ] **Step 4: Implement**
- [ ] **Step 5: Check a callable across a pause inside `llm`.** Add a case where the scripted model calls the remote tool and a second tool that raises an interrupt nothing settles, so the run pauses inside the tool loop, and the driver resumes it. A created tool rebuilds from its checkpoint through `restoreCreatedTool`, so this should pass. A failure here is a bug to fix in this task.
- [ ] **Step 6: Run the tests, `make`, `pnpm run typecheck`, and `pnpm run lint:structure`**
- [ ] **Step 7: Commit**

### Task 7: Chat

**Files:**
- Modify: `lib/runtime/invocationOptions.ts`
- Modify: `lib/runtime/node.ts`
- Modify: `lib/serve/agent/agentHandler.ts`
- Test: `lib/serve/agent/agentChat.integration.test.ts`, `lib/runtime/invocationOptions.test.ts`, `tests/agency-js/agent-connect/`

**Interfaces:**
- Consumes: `chatRequestSchema` and `callReplySchema` from Task 2. `ConnectionStore.saveMessages` from Task 2. `tool(connection, "chat")` from Task 6.
- Produces: `InvocationOptions.messages?: MessageJSON[]`, the messages a fresh node run starts its first thread with. The Chat route, `POST /chat`.

`agency run --messages` seeds a run's first thread in `runNodeCore` (`lib/runtime/node.ts`, near line 475), from `takeSeedMessages()`, which reads the `--messages` file once per process. This task seeds from the new option at that same spot:

```ts
const seed = invocation?.messages ?? (isIpcMode(execCtx.host) ? null : takeSeedMessages());
if (seed !== null) {
  seedFirstThread(threadStore, seed);
}
```

When the option is present it wins, and the process's own seed is not read. A served process must never put its own `--messages` file into a caller's chat. `RunNodeArgs.messages` is not used for this: it only reaches the `onAgentStart` hook.

The doc comment on the new field says what the comments on `logFile` and `hostConfig` say: only the program that starts the run sets it, and a host that serves requests must never copy a request's field into it. The agent handler obeys that, because the messages come from its own store.

After the run, the handler reads the conversation from the node result's `messages`, which `createReturnObject` puts there (`lib/runtime/utils.ts`), and saves it to the store.

**When `chat` pauses.** `chat` is a node. If the model picks a tool whose interrupt nothing settles, the run pauses and returns a checkpoint. The handler replies `{ success: false, error: "The call needed an approval that nobody gave." }`, logs the effect's name, drops the checkpoint, and does not save the conversation (Review 6).

**One Chat at a time on a connection.** A Chat reads the saved conversation, runs, and saves. Two that overlap would both read the same history, and the second save would erase the first one's turn. A model can cause this by calling the `chat` tool twice in one reply. The handler value keeps an object of the connection ids that have a Chat in progress. A second Chat on one of those ids gets 409 with `{ error: "This agent is still answering an earlier message." }` (Review 9). The id is removed when the Chat ends, whether it returned, failed, or threw.

- [ ] **Step 1: Add a `chat` node to a second fixture.** Use a deterministic model client, as `tests/agency-js/coordinator-session-tools` does, so no real model is called:

```agency
public node chat(caller: Caller, message: string) {
  return llm(message)
}
```

- [ ] **Step 2: Write the failing handler tests**
  - Chat with `{ message: "one" }` returns the scripted reply.
  - On a second Chat with `{ message: "two" }`, the model client receives the first user message, the first reply, and the second user message, in that order.
  - Two connections do not see each other's messages.
  - Chat on a program with no `public node chat` returns 404 with `{ error: "This agent does not offer chat." }`. List returns `chat: false` for it, and Describe `chat` returns the 404 for a tool that is not offered.
  - A request body that also carries a `messages` field is refused with 400. The caller cannot supply history.
  - Two Chats started on one connection without awaiting the first: one returns a reply and the other returns the 409. A third Chat after both have ended succeeds. (Review Focus 7.)
  - A fixture whose `chat` offers a tool that raises an interrupt nothing settles, with a scripted model that calls it: the reply is the failure above, it contains neither "checkpoint" nor the effect's name, and the next Chat does not see the failed turn. (Review Focus 6.)
  - In `lib/runtime/invocationOptions.test.ts`: a node run with `messages` set starts its first thread with them, and the process's own seed is not read.
- [ ] **Step 3: Write the failing end-to-end case** in `tests/agency-js/agent-connect/`: a calling program gets `tool(other, "chat")?`, calls it twice, and the offering side's model client sees both turns on the second call.
- [ ] **Step 4: Run them and see them fail**
- [ ] **Step 5: Implement**
- [ ] **Step 6: Run the tests, `pnpm run typecheck`, and `pnpm run lint:structure`**
- [ ] **Step 7: Commit**

### Task 8: the callback address, and the docs

**Files:**
- Modify: `docs/dev/hosting/agent-connections.md`
- Modify: `lib/stdlib/agentToolTrace.ts` if the trace test asks for a line
- Test: `tests/agency-js/agent-connect/`

**Interfaces:**
- Consumes: `Caller.callback` from Task 2, which the handler already stores. `connect`'s `callback` parameter from Task 5.

Nothing new is built for calling back. The offering program calls `connect(caller.callback, name: "bmo")`, and that is an ordinary connection in the other direction. This task proves it and documents it.

`lib/stdlib/agentToolTrace.test.ts` fails on a tool with no trace line defined. `connect` and `tool` are functions an agent may be given, so give each a line.

- [ ] **Step 1: Write the failing test.** Two handlers on two ports, A and B. A's program connects to B with `callback` set to A's address. B's offered tool connects back to `caller.callback`, calls A's `greet`, and returns what it got. The test expects A's greeting to come back through B.
- [ ] **Step 2: Run it and see it fail**
- [ ] **Step 3: Implement what is missing**
- [ ] **Step 4: Add the calling side to `docs/dev/hosting/agent-connections.md`:**
  - The connections a run holds, and what a restore does to them.
  - Why the secret is kept off the `Connection`.
  - That the secret is in every checkpoint the run takes. A program served with `agency serve http` hands its checkpoints to its callers, so it hands them the secrets of the connections it opened.
  - What a repeated call means for a tool that is not idempotent.
  - How chat history is stored and seeded, and why only one Chat runs at a time on a connection.
  - That the address always comes from the held connection.
  - That a tool's description is text the other agent wrote, and that it goes into the model's tool list when the program passes the tool to `llm`. A tool's result reaches the model as a tool result. A description sits where models tend to follow instructions. The checks in `tool` cover the name and the schema and do not cover what the description says.
- [ ] **Step 5: Run the tests, `make`, `pnpm run typecheck`, `pnpm run lint:structure`, and prettier on this PR's TypeScript files**
- [ ] **Step 6: Check the PR's diff against `docs/dev/contributing/anti-patterns.md`**
- [ ] **Step 7: Commit, push, and open PR 2**

---

## PR 3: asking the owner

### Task 9: choose how the owner is asked

This task is an experiment. Its output is a section added to this plan, and the owner reviews that section before Task 10 starts.

The goal is the behavior in the spec: an interrupt on the offering side that no rule and no program handler settles is shown to the owner, and the caller's request stays open until the owner answers. A served function cannot pause, so there are two candidate mechanisms.

An outermost handler that asks the owner is not a candidate. Fact 7 says no handler sees another handler's verdict, so that handler would ask the owner about every interrupt, including the ones the program's own handlers approved (Review 12).

**Candidate A: ask where the run rejects.** Task 3 made the runtime reject a served function's interrupt at the spot where the handler chain has ended with no answer. At that spot the runtime calls an `askOwner` function from `InvocationOptions` when one is set, and rejects as before when none is. The owner's answer is then the interrupt's answer. The questions to answer: can the run wait there without breaking the rule that a handler never pauses, and does a reject from a handler or a policy rule still end the chain before this spot is reached?

**Candidate B: run the call inside a node.** A served node can pause and return its interrupts to TypeScript, and `resolveInterruptBatches` in `lib/runtime/interruptResolution.ts` already loops "decide a batch, resume, repeat". The question to answer: is there a way to run a function the `tools` node returned inside a node run, without the compiler generating a new node for every program?

- [ ] **Step 1: Write one test that states the goal**, in `lib/serve/agent/agentOwner.integration.test.ts`, against a handler option that does not exist yet:
  - A tool whose interrupt nothing settles calls the owner function once, with the effect and its data. Approving returns the tool's value. Rejecting returns `{ success: false, error: "The agent's owner declined this call." }`.
  - A tool whose interrupt a `handle ... with approve` inside the program settles does not call the owner function.
  - A tool whose interrupt a policy rule rejects does not call the owner function.
- [ ] **Step 2: Try candidate A** on a branch of the worktree, and record which of the three cases pass.
- [ ] **Step 3: Try candidate B** if A fails any case, and record the same.
- [ ] **Step 4: Write the result into this plan** as a section named "How the owner is asked", with the chosen mechanism, the cases that pass, and anything the other candidate could not do. Stop for the owner's review.

#### How the owner is asked

Written 2026-12-05, after the experiment. This section waits for the
owner's review. Task 10 starts after it.

**The mechanism: candidate A.** A run can be given someone to ask, as
`InvocationOptions.askOwner`. When an interrupt's handler chain ends with
no approval and no rejection, the runtime calls that function and waits
for the answer, and the answer becomes the interrupt's answer.

```ts
const handler = await createAgentHandler("/path/to/bmo.js", {
  policy,
  askOwner: async (question) => {
    // question.caller, question.effect, question.message, question.data
    return showAlertAndWait(question); // { type: "approve" } or { type: "reject" }
  },
});
```

The code is `askOwnerAbout` in `lib/runtime/interrupts.ts`, called from
`interruptWithHandlers` between the handler chain and `renderVerdict`.

**The cases that pass.** The experiment's code and its test,
`lib/serve/agent/agentOwner.integration.test.ts`, are on the branch
`adit/agent-connect-owner`. All six cases pass:

| Case | The owner is asked | The caller gets |
| --- | --- | --- |
| Nothing settled the interrupt, and the owner approves | once, with the caller, the effect, the message, and the data | the tool's value |
| Nothing settled it, and the owner rejects | once | "The agent's owner declined this call." |
| A `handle ... with approve` in the program settled it | no | the tool's value |
| A policy rule rejected it | no | "The call needed an approval that nobody gave." |
| A policy rule approved it | no | the tool's value |
| Nothing settled it, and no `askOwner` was given | nobody to ask | "The call needed an approval that nobody gave." |

**The two questions Task 9 asked about candidate A.**

1. *Can the run wait there without breaking the rule that a handler never
   pauses?* Yes. The wait is after the handler chain has finished, so no
   handler is running. Nothing is checkpointed: the run is an ordinary
   function waiting on a promise. A raise from inside a handler function
   is not asked about, and keeps the refusal it gets today.
2. *Does a reject from a handler or a policy rule still end things before
   the owner is asked?* Yes. `askOwnerAbout` returns at once when the
   chain's outcome is `rejected` or `approved`. The fourth and fifth cases
   above pin this.

**Candidate B was not tried.** Candidate A passed every case, and B needs
a way to run a function the `tools` node returned inside a node run.

**What this adds to the interrupt runtime.** One more place an interrupt
can be answered. Today the order is: handlers and the root policy, then
either a pause for whoever started the run, or a rejection. With
`askOwner` set, the last step is "ask this function and wait". The
function is supplied by the program that starts the run, per run, like
`inputOverride`. It is never saved in a checkpoint.

This applies to any run that is given `askOwner`, a node run as well as a
function call. A node run given one asks and waits where it would
otherwise pause and return a checkpoint.

**What the experiment did not cover.** Task 10 has to settle these:

- **The `tools` and `chat` nodes.** The experiment passes `askOwner` only
  to a tool call. Passing it to the `tools` node and the `chat` node would
  make an interrupt there ask the owner too, in place of today's refusal.
- **An incoming connection that no rule settles.** It is still refused. No
  run exists at that point, so the handler would call `askOwner` itself.
- **Time while the owner decides.** A time budget on the run keeps running
  while it waits, and the caller gives up after ten minutes. If the caller
  gives up first, a later answer from the owner still resumes the tool on
  the offering side.
- **Several calls waiting at once.** Each calls `askOwner` on its own. An
  app showing alerts can take them in any order. `agency serve agent
  --interactive` has one terminal, so it has to show one prompt at a time.
- **Telling the caller it was the owner.** The experiment tells an owner's
  rejection from a rule's by remembering, per call, that the owner said
  no. That works, and Task 10 should find a cleaner way.
- **A raise that expects a value** (`const x = raise ...`). The owner's
  approval can carry a value, and the experiment has no test for it.

### Task 10: ask the owner

**Files:**
- Modify: `lib/serve/agent/agentHandler.ts`, `lib/cli/serve.ts`
- Modify: `docs/dev/hosting/agent-connections.md`, the spec
- Test: `lib/serve/agent/agentOwner.integration.test.ts`, `lib/cli/serveAgent.spawn.test.ts`

**Interfaces:**
- Produces, on `AgentHandlerOptions`:

```ts
/** Shows the owner one interrupt and returns their answer. Absent means
 *  nobody can be asked, and what no rule settles is refused. */
askOwner?: (question: OwnerQuestion) => Promise<InterruptResponse>;

export type OwnerQuestion = {
  caller: Caller;
  effect: string;
  message: string;
  data: Record<string, unknown>;
};
```

  This function shows a question to a person and returns what they said. It makes no decision of its own. Rules stay in the policy.

- `agency serve agent --interactive` supplies an `askOwner` that shows the prompt `agency run --interactive` shows (`approvalQuestion` and `terminalPrompt` in `lib/runtime/interruptPrompts.ts`), one prompt at a time. With no terminal, the flag is refused at startup.
- An incoming connection that no rule settles is also sent to `askOwner`, with the name `std::incomingConnection`. The prompt says "unproven name" when `verified` is false. If a callback's prompt needs to say which connection it answers, this task adds that field to the Connect message and raises `PROTOCOL_VERSION`.

The steps depend on the mechanism Task 9 chose, so they are written after the owner approves that section. They will include these tests, whatever the mechanism:
- The three cases from Task 9.
- Two calls waiting at once are asked one at a time, and each answer reaches the right call.
- The caller's time limit passes while the owner is being asked. The caller gets the time-limit failure, and a later answer from the owner does nothing.
- The reply to a rejected call contains neither the effect's name nor its data.

---

## What this plan does not build

These are in the spec's "What this does not cover", and no task here touches them: reaching a run in progress, tickets and polling, a policy that differs by caller, discovery, MCP and A2A, sending code to run, encryption, adding a connection's tools to `agency agent` during a session, and reporting `blocked` to Rex or Herdr while the owner is being asked.

## Decisions in this plan the owner has not seen

1. PR 1 and PR 2 refuse an interrupt that no rule settles, and asking the owner comes in PR 3.
2. `serve agent` may listen on a non-loopback address with no API key, and prints a line saying so.
3. The connection id and secret travel in two headers, and the store keeps a hash of the secret.
4. `connect` takes an optional `key`, which is how a caller proves its name.
5. A callable's body is a stdlib function named `_callAgentTool`, because `createTool` needs a registered Agency function.
6. `tool` sends a request to the other agent each time it is called, and raises no effect for it.
7. `public` is a modifier only in front of `node` and is not a reserved word, so a variable named `public` still compiles. The function markers `destructive`, `idempotent`, and `handoff` are all reserved words, so this has no precedent in the parser.
8. PR 1 makes the runtime reject a served function's interrupt that nobody answered. This also changes `agency serve http`: such a call returns a rejection where it returned a checkpoint error.
9. Every compiled module gains one exported line, `__publicNodes`, so the generated fixtures change in PR 1.
10. A serving policy with a `"*"` approve rule also approves every incoming connection. The plan pins this with a test and documents it, and does not special-case it.
11. A second Chat on a connection that is still answering gets a 409.
12. A tool's description is not limited in length or checked for content. The reviewer suggested the owner may want a length limit.
