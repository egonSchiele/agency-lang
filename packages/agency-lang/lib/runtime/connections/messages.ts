// The messages two connected agents exchange. Two agents can run different
// versions of agency-lang, so every shape here is stated in full and this
// file imports no runtime type. A field added to a runtime type does not
// reach the wire unless it is added here. See
// docs/dev/hosting/agent-connections.md.
import { z } from "zod";

/** Sent in the Connect reply as `agency`. A caller that receives a higher
 *  number does not know the format and refuses the connection. */
export const PROTOCOL_VERSION = 1;

/** The name the chat endpoint is reached under, so no tool may have it. */
export const CHAT_TOOL_NAME = "chat";

const CONNECTION_ID = /^conn-[0-9a-f]{12}$/;

/** A connection id is `conn-` and twelve hex digits. Both sides check an
 *  id with this before using it: the offering side before it becomes a
 *  path, and the calling side before it holds one. */
export function isConnectionId(text: string): boolean {
  return CONNECTION_ID.test(text);
}

/** The error in a 403 reply to Connect when the serving policy refuses the
 *  caller. A caller tells this refusal from the server's Host check, which
 *  also answers 403, by this text. */
export const DECLINED_ERROR = "The agent declined the connection.";

/** Every message but Connect carries the connection's id in this header,
 *  and its secret as `Authorization: Bearer <secret>`. */
export const CONNECTION_HEADER = "x-agency-connection";

export const callerSchema = z
  .object({
    /** What the caller said it is called. */
    name: z.string(),
    /** True when the caller proved the name with a key. */
    verified: z.boolean(),
    /** True when the caller sent the key from this program's entry in
     *  `<agency home>/agents/`. It could read that folder, so it runs as
     *  the same user on this machine. The name is still only what it said.
     *  A connection stored before this field existed reads as false. */
    sameUser: z.boolean().default(false),
    /** Where the request came from. */
    address: z.string(),
    /** An address where the caller is itself open for connections. */
    callback: z.string().nullable(),
  })
  .strict();
export type Caller = z.infer<typeof callerSchema>;

/** The caller as a served program's `tools` and `chat` nodes are given
 *  it: the stored caller, and the id of the connection the request came
 *  on. A program keeps what belongs to one conversation under that id.
 *  It is a second type because a caller exists before its connection
 *  does: the policy decides whether to let one in before any id is made.
 *  So a policy rule never sees `connection`, and a connection's file
 *  never stores it. `tools` are the descriptions of the tools the caller
 *  lends on this connection (`callerToolSchema`), which a rule never sees
 *  either. */
export type ServedCaller = Caller & { connection: string; tools: WireCallerTool[] };

export const connectRequestSchema = z
  .object({
    name: z.string(),
    key: z.string().optional(),
    callback: z.string().optional(),
  })
  .strict();
export type ConnectRequest = z.infer<typeof connectRequestSchema>;

/** The most bytes an agent's picture may have: 256 KiB. */
export const AVATAR_MAX_BYTES = 262_144;

/** The kinds of picture an agent may have. No SVG: it can carry scripts. */
export const AVATAR_TYPES = ["image/png", "image/jpeg"] as const;

/** What Connect says about the agent's picture. The bytes themselves are
 *  fetched apart, with `GET /avatar`, so a caller that shows no pictures
 *  never downloads one. */
export const avatarInfoSchema = z.object({
  type: z.enum(AVATAR_TYPES),
  bytes: z.number().int().positive().max(AVATAR_MAX_BYTES),
  /** The SHA-256 of the bytes, in hex. A caller that has a copy with this
   *  hash keeps it. */
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type AvatarInfo = z.infer<typeof avatarInfoSchema>;

/** Text of at most `limit` characters. An emoji counts as one, as it does
 *  in the description of an entry in the list of agents. */
const textOfAtMost = (limit: number) =>
  z
    .string()
    .max(limit * 2)
    .refine((text) => Array.from(text).length <= limit);

/** Who the agent that accepted a connection says it is. The name is only
 *  what it said, as a caller's name is. */
export const agentIdentitySchema = z.object({
  name: textOfAtMost(64),
  description: textOfAtMost(200),
  avatar: avatarInfoSchema.nullable(),
});
export type AgentIdentity = z.infer<typeof agentIdentitySchema>;

export const connectReplySchema = z.object({
  agency: z.number().int().positive(),
  id: z.string(),
  secret: z.string(),
  /** Absent from an agent built before identities, and from one served
   *  with none. An identity that does not fit the schema, such as a name
   *  that is too long, reads as absent: it never fails the connection. */
  agent: agentIdentitySchema.optional().catch(undefined),
});
export type ConnectReply = z.infer<typeof connectReplySchema>;

export const offeredToolSchema = z.object({ name: z.string(), description: z.string() });
export type OfferedTool = z.infer<typeof offeredToolSchema>;

export const listReplySchema = z.object({
  offered: z.array(offeredToolSchema),
  chat: z.boolean(),
});
export type ListReply = z.infer<typeof listReplySchema>;

/** The reply to Check for a connection that is still accepted. One that
 *  is not gets the 401 every message gets. */
export const checkReplySchema = z.object({ connected: z.literal(true) });
export type CheckReply = z.infer<typeof checkReplySchema>;

/** One tool's full description. The parameter schema is a JSON Schema
 *  whose top level is an object, because a tool takes named arguments. */
export const wireToolSchema = z
  .object({
    name: z.string().min(1),
    description: z.string(),
    inputSchema: z.object({ type: z.literal("object") }).loose(),
    params: z.array(
      z.object({ name: z.string(), hasDefault: z.boolean(), variadic: z.boolean() }).strict(),
    ),
    destructive: z.boolean(),
    idempotent: z.boolean(),
  })
  .strict();
export type WireTool = z.infer<typeof wireToolSchema>;

export const callRequestSchema = z.object({ args: z.record(z.string(), z.unknown()) }).strict();
export type CallRequest = z.infer<typeof callRequestSchema>;

/** A value of any kind, `undefined` included. JSON leaves out a key whose
 *  value is undefined, and a bare `z.unknown()` refuses an object with the
 *  key missing. So every such value on the wire is read with this: a
 *  missing key is an undefined value. */
const anyValue = z.unknown().catch(undefined);

export const callReplySchema = z.union([
  z.object({ success: z.literal(true), value: anyValue }),
  z.object({ success: z.literal(false), error: z.string() }),
]);
export type CallReply = z.infer<typeof callReplySchema>;

/** Strict, so a caller cannot send earlier messages: the offering side's
 *  own copy of the conversation is the only one. */
export const chatRequestSchema = z.object({ message: z.string() }).strict();
export type ChatRequest = z.infer<typeof chatRequestSchema>;

/** `host` comes only with a refused Host name: the name as the server saw
 *  it, so a caller behind a proxy that rewrites `Host` learns what to
 *  allow. */
export const errorReplySchema = z.object({ error: z.string(), host: z.string().optional() });
export type ErrorReply = z.infer<typeof errorReplySchema>;

// ── Caller tools ──
// A caller can lend the other agent functions of its own for the length
// of a call. It registers their descriptions once, with
// `POST /caller-tools`. A call's reply can then ask the caller to run
// some, and the caller posts their results to `POST /caller-tool-answers`.
// See "Caller tools" in docs/dev/hosting/agent-connections.md.

/** The effect a served program raises to ask its caller to run a tool. */
export const CALLER_TOOL_EFFECT = "std::callerTool";

/** The most bytes the calling side posts as one round's answers. The
 *  listener takes 10 MB in one request (`MAX_BODY_BYTES` in
 *  lib/serve/constants.ts) and closes the connection on more. This is
 *  below it, so a result that is too large is a failure the other agent
 *  can read and not a dropped connection. */
export const CALLER_TOOL_ANSWERS_MAX_BYTES = 8 * 1024 * 1024;

/** The most tools one connection may register. */
export const CALLER_TOOLS_MAX = 64;

/** The most characters one registered description may have as JSON. They
 *  are kept in the connection's file, which is read on every message. */
export const CALLER_TOOL_MAX_CHARS = 16_384;

/** The most requests one reply may ask for. */
export const CALLER_TOOL_BATCH_MAX = 64;

/** The most requests one call may ask for, over all its replies. */
export const CALLER_TOOL_CALL_MAX = 1_000;

/** One tool a caller lends: a tool's description, and the JSON Schema of
 *  what it returns when it succeeds, or null when that is not known. */
export const callerToolSchema = wireToolSchema
  .extend({ returns: anyValue.transform((value): unknown => value ?? null) })
  .strict()
  .refine((tool) => JSON.stringify(tool).length <= CALLER_TOOL_MAX_CHARS);
export type WireCallerTool = z.infer<typeof callerToolSchema>;

export const callerToolsRequestSchema = z
  .object({ tools: z.array(callerToolSchema).min(1).max(CALLER_TOOLS_MAX) })
  .strict();
export type CallerToolsRequest = z.infer<typeof callerToolsRequestSchema>;

/** One request for the caller to run a tool it lent. */
export const callerToolRequestSchema = z.object({
  id: z.string().min(1),
  tool: z.string(),
  args: z.record(z.string(), z.unknown()),
});
export type CallerToolRequest = z.infer<typeof callerToolRequestSchema>;

/** A reply to Call, Chat or `POST /caller-tool-answers` that is not the
 *  call's result: the run paused, and it carries on when the caller has
 *  run these tools. `call` names the call in every answer to it. */
export const callerToolsReplySchema = z.object({
  callerTools: z.object({
    call: z.string().min(1),
    requests: z.array(callerToolRequestSchema).min(1).max(CALLER_TOOL_BATCH_MAX),
  }),
});
export type CallerToolsReply = z.infer<typeof callerToolsReplySchema>;

/** What a caller's tool returned. A failure carries a message the caller
 *  chose to send, and whether an interrupt of the tool was rejected. */
export const callerToolResultSchema = z.union([
  z.object({ ok: z.literal(true), value: anyValue }),
  z.object({ ok: z.literal(false), error: z.string(), rejected: z.boolean().default(false) }),
]);
export type CallerToolResult = z.infer<typeof callerToolResultSchema>;

export const callerToolAnswersRequestSchema = z
  .object({
    call: z.string().min(1),
    answers: z
      .array(z.object({ id: z.string().min(1), result: callerToolResultSchema }))
      .min(1)
      .max(CALLER_TOOL_BATCH_MAX),
  })
  .strict();
export type CallerToolAnswersRequest = z.infer<typeof callerToolAnswersRequestSchema>;

// ── Scopes ──
// A scope is a permission a caller holds on one connection. The caller
// asks with `POST /scopes`, and the offering side's policy or owner
// answers.

/** Every scope there is. `parent`: the caller is the parent of the runs it
 *  starts, as a program is of a `run()` it calls. A scope's name is one
 *  plain word with no colon, so it never looks like an effect. */
export const KNOWN_SCOPES = ["parent"] as const;
export type Scope = (typeof KNOWN_SCOPES)[number];

export function isKnownScope(text: string): text is Scope {
  return (KNOWN_SCOPES as readonly string[]).includes(text);
}

/** The scopes a caller asks for. A name this side does not know is not an
 *  error: it is never granted. */
export const scopesRequestSchema = z.object({ scopes: z.array(z.string()).max(16) }).strict();
export type ScopesRequest = z.infer<typeof scopesRequestSchema>;

/** The scopes the connection now holds. */
export const scopesReplySchema = z.object({ scopes: z.array(z.string()) });
export type ScopesReply = z.infer<typeof scopesReplySchema>;

// ── A call whose caller is the run's parent ──
// A run started over a connection that holds `parent` answers its call
// with a stream: one JSON value on each line. The lines are the messages a
// `run()` child sends its parent process (lib/runtime/ipcChild.ts). Each
// shape is stated here in full, and messages.test.ts keeps each equal to
// the runtime's type.

/** The `Content-Type` of a reply that is a stream of lines. */
export const STREAM_CONTENT_TYPE = "application/x-ndjson";

/** The most bytes one line may have: 8 MiB. A sender drops a larger
 *  `callback` line and fails the call for any other. A reader stops
 *  reading a line at this length and fails the call. */
export const STREAM_LINE_MAX_BYTES = 8 * 1024 * 1024;

/** A caller may name, in this header, the callbacks it has registered, as
 *  names with commas between them. Only those are then written to the
 *  stream. Without the header, every callback but `onLog` is. */
export const CALLBACKS_HEADER = "x-agency-callbacks";

/** A caller that holds `parent` may send its trace id in this header. The
 *  run's id then starts with it (`servedRunId`), so a reader finds both
 *  sides' logs from the caller's trace id. */
export const TRACE_HEADER = "x-agency-trace";

/** The shape of a trace id, as the runtime mints one. A caller's trace id
 *  becomes part of a run id here, and a run id becomes part of a file
 *  name, so nothing else is taken. */
export const TRACE_ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;

/** How many characters of a served run's id are its own, after the
 *  caller's trace id and a `-`. */
export const SERVED_RUN_OWN_CHARS = 10;

/**
 * The run id of a served run whose caller sent `callerTrace`:
 * `<callerTrace>-<own>`, where `own` is `SERVED_RUN_OWN_CHARS` characters
 * that no other run has. Null when `callerTrace` is not a trace id, or is
 * so long that the run id would not be one.
 *
 * The run does not take the caller's trace id as it is. One caller run
 * sends the same trace id on every call, and two of its calls can run at
 * once in one process. A run's trace file and its kept log writer are
 * found by run id, so each run needs an id of its own.
 */
export function servedRunId(callerTrace: string, own: string): string | null {
  const runId = `${callerTrace}-${own}`;
  const usable =
    own.length === SERVED_RUN_OWN_CHARS &&
    TRACE_ID_SHAPE.test(callerTrace) &&
    TRACE_ID_SHAPE.test(runId);
  return usable ? runId : null;
}

/** Whether `runId` is the id of a served run that was started by a call
 *  from the run whose trace id is `callerTrace`. The length is checked as
 *  well as the start: `t-1-more-…` is a run of `t-1-more`, not of `t-1`. */
export function isServedRunOf(runId: string, callerTrace: string): boolean {
  return (
    runId.startsWith(`${callerTrace}-`) &&
    runId.length === callerTrace.length + 1 + SERVED_RUN_OWN_CHARS
  );
}

/** Whether `runId` was started by a call from the run whose trace id is
 *  `traceId`, or by a call from a run that one started, and so on. */
export function isServedUnder(runId: string, traceId: string): boolean {
  const caller = runId.slice(0, -(SERVED_RUN_OWN_CHARS + 1));
  return (
    runId.startsWith(`${traceId}-`) &&
    isServedRunOf(runId, caller) &&
    (caller === traceId || isServedUnder(caller, traceId))
  );
}

/** What ends a call whose `interrupt`, `interrupted` or `result` line would
 *  be over `STREAM_LINE_MAX_BYTES`. */
export const REPLY_TOO_LARGE = "The agent's reply was too large to send.";

/** What ends a call that was answered after the offering program was
 *  compiled again: its checkpoint cannot resume in the new code. */
export const UPDATED_WHILE_WAITING =
  "This agent was updated while the call waited, so it cannot carry on. Ask again.";

/** The error of a 404 for a decision or an answer that names nothing this
 *  connection's runs wait on: it was answered already, it was displaced,
 *  or another connection made the call. */
export const NO_LONGER_WAITING = "This agent is no longer waiting for that answer.";

/** Where an interrupt came from, as one agent tells another: the names,
 *  for display. A caller's groups, addresses and connection ids are never
 *  sent on. The receiver sets the rest itself, from its own connection. */
export const interruptSourceNamesSchema = z.object({
  name: z.string(),
  via: z.array(z.string()),
});
export type InterruptSourceNames = z.infer<typeof interruptSourceNamesSchema>;

const scopedFieldSchema = z.object({
  field: z.string(),
  matchSubpaths: z.boolean(),
  matchPrefix: z.boolean().optional(),
});

/** The fields an "always" rule pins for an effect, from its declaration on
 *  the sending side. A receiver may ignore it. A malformed one is read as
 *  missing, so the call carries on and the prompt offers no scoped rule. */
const alwaysScopeSchema = z.array(scopedFieldSchema).optional().catch(undefined);

/** What is being decided, as `InterruptInfo` in the runtime has it. */
export const interruptInfoSchema = z.object({
  effect: z.string(),
  message: z.string(),
  data: anyValue,
  origin: z.string(),
  expectsValue: z.boolean().optional(),
  /** Set when the raise does not wait for a person: what it fails with
   *  when nobody answers. A receiver that knows no such field asks. */
  unanswered: z.string().optional(),
  alwaysScope: alwaysScopeSchema,
  from: interruptSourceNamesSchema.optional(),
});
export type WireInterruptInfo = z.infer<typeof interruptInfoSchema>;

/** What one side's handler chain said about an interrupt. Never a
 *  verdict: the run merges it with its own chain's outcome. */
export const handlerChainOutcomeSchema = z.union([
  z.object({ kind: z.literal("rejected"), value: anyValue }),
  z.object({ kind: z.literal("approved"), value: anyValue }),
  z.object({ kind: z.literal("propagated") }),
  z.object({ kind: z.literal("noResponse") }),
]);
export type WireHandlerChainOutcome = z.infer<typeof handlerChainOutcomeSchema>;

/** An interrupt nobody settled, with no checkpoint: the paused run stays
 *  with the agent that ran it. */
export const serializedInterruptSchema = z.object({
  type: z.literal("interrupt"),
  interruptId: z.string(),
  runId: z.string(),
  effect: z.string(),
  message: z.string(),
  data: anyValue,
  origin: z.string(),
  expectsValue: z.boolean().optional(),
  alwaysScope: alwaysScopeSchema,
  from: interruptSourceNamesSchema.optional(),
});
export type WireSerializedInterrupt = z.infer<typeof serializedInterruptSchema>;

export const interruptResponseSchema = z.union([
  z.object({ type: z.literal("approve"), value: z.unknown().optional() }),
  z.object({ type: z.literal("reject"), value: z.string().optional() }),
]);
export type WireInterruptResponse = z.infer<typeof interruptResponseSchema>;

/** One answer to a paused run's interrupt, as `agency attach` sends one. */
export const heldAnswerSchema = z.object({
  interruptId: z.string(),
  response: interruptResponseSchema,
});
export type WireHeldAnswer = z.infer<typeof heldAnswerSchema>;

/** The run asks its caller's handler chain about an interrupt. The caller
 *  answers with `POST /decisions`. */
export const interruptLineSchema = z.object({
  type: z.literal("interrupt"),
  interruptId: z.string(),
  interrupt: interruptInfoSchema,
});
export type InterruptLine = z.infer<typeof interruptLineSchema>;

/** One lifecycle event of the run, whole. */
export const callbackLineSchema = z.object({
  type: z.literal("callback"),
  name: z.string(),
  data: anyValue,
});
export type CallbackLine = z.infer<typeof callbackLineSchema>;

/** One paid call's spend. Loose: the runtime's `normalizeIpcUsageDelta`
 *  treats every field as untrusted. */
export const invocationUsageLineSchema = z
  .object({
    type: z.literal("invocationUsage"),
    cost: z.unknown().optional(),
    tokens: z.unknown().optional(),
    unpricedCallCount: z.unknown().optional(),
    entry: z.unknown().optional(),
    provider: z.unknown().optional(),
    attributionLost: z.unknown().optional(),
  })
  .loose();
export type InvocationUsageLine = z.infer<typeof invocationUsageLineSchema>;

/** Some of the run's spend may not have been reported. */
export const invocationUsageIncompleteLineSchema = z.object({
  type: z.literal("invocationUsageIncomplete"),
});
export type InvocationUsageIncompleteLine = z.infer<typeof invocationUsageIncompleteLineSchema>;

/** The run paused on interrupts nobody settled, and this ends the reply.
 *  The caller answers every one of them with `POST /answers`. */
export const interruptedLineSchema = z.object({
  type: z.literal("interrupted"),
  interrupts: z.array(serializedInterruptSchema).min(1),
});
export type InterruptedLine = z.infer<typeof interruptedLineSchema>;

/** The run ended, and this ends the reply. */
export const resultLineSchema = z.object({
  type: z.literal("result"),
  reply: callReplySchema,
});
export type ResultLine = z.infer<typeof resultLineSchema>;

export const streamLineSchema = z.union([
  interruptLineSchema,
  callbackLineSchema,
  invocationUsageLineSchema,
  invocationUsageIncompleteLineSchema,
  interruptedLineSchema,
  resultLineSchema,
]);
export type StreamLine = z.infer<typeof streamLineSchema>;

/** `POST /decisions`: the caller's chain outcome for one `interrupt` line.
 *  It is the `decision` message a parent process sends a child. */
export const decisionRequestSchema = z
  .object({ interruptId: z.string(), outcome: handlerChainOutcomeSchema })
  .strict();
export type DecisionRequest = z.infer<typeof decisionRequestSchema>;

/** `POST /answers`: one answer for every interrupt of a paused run. The
 *  reply is the stream, carrying on. */
export const answersRequestSchema = z
  .object({ answers: z.array(heldAnswerSchema).min(1) })
  .strict();
export type AnswersRequest = z.infer<typeof answersRequestSchema>;
