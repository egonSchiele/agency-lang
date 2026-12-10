// The wire between a running program and the debugger attached to it: one
// long-lived two-way channel. The run side holds the driver and sends a
// request for each `DebuggerIO` method it calls; the UI side answers with
// a reply carrying the method's return value. One-way methods (`log`,
// `setMode`, the spinner) are notices and get no reply. Five messages are
// not methods: `client`, the first message a connection sends, saying
// what it is (`sessionRules.ts` has what follows from that); `hello` from
// the run when a party joins; `finished` from the run when the program
// ends; `refused` when a party cannot join; and `status`, the answer a
// probe gets. Two more go to the parties of a session with more than
// one: `parties`, who is on the run, and `answered`, that another party
// answered a request first. Two messages go the other way unprompted:
// `pause`, asking the running program to stop at its next statement, and
// `detach`, a CLI visit releasing its hold. A terminal debugger's connection is its session, so closing
// it is the detach; a CLI visit's session is held by the run between
// visits.
//
// A checkpoint crosses as `checkpoint.toJSON()` run through the native
// type replacer, the way `debugStep` prepares the `onCheckpoint` payload,
// and comes back through `Checkpoint.fromJSON` after the reviver.
import { checkpointEditsSchema } from "../../runtime/state/checkpointPatch/index.js";
import { z } from "zod";

import type { HeldAnswer } from "../../runtime/heldQuestions.js";
import type { InterruptResponse } from "../../runtime/interruptResponse.js";
import type { SerializedInterrupt } from "../../runtime/ipcChild.js";
import type { DebuggerCommand, DebuggerIO } from "../types.js";

/** The `DebuggerIO` methods that expect an answer. */
export const REQUEST_METHODS = [
  "render",
  "waitForCommand",
  "showRewindSelector",
  "answerGuardTrip",
  "showCheckpointsPanel",
  "promptForNodeArgs",
  "promptForInput",
] as const;

/** The `DebuggerIO` methods that return at once. */
export const NOTICE_METHODS = [
  "log",
  "setMode",
  "setPending",
  "setBusy",
  "appendStdout",
  "renderActivityOnly",
  "startSpinner",
  "stopSpinner",
] as const;

export type RequestMethod = (typeof REQUEST_METHODS)[number];
export type NoticeMethod = (typeof NOTICE_METHODS)[number];

/** What a connection says it is, in its first message. A `terminal` is
 *  a person's debugger, whose connection is its session; a `cli` is one
 *  visit of `agency debug session`, whose session the run holds between
 *  visits; a `probe` wants the session's state and nothing else; a
 *  `watch` is `agency attach`, which answers the questions the program
 *  holds and never joins a debugger session. */
export const CLIENT_KINDS = ["terminal", "cli", "probe", "watch"] as const;
export type ClientKind = (typeof CLIENT_KINDS)[number];
/** The kinds that stay on the session, and so can answer a request. */
export const PARTY_KINDS = ["terminal", "cli"] as const;
export type PartyKind = (typeof PARTY_KINDS)[number];

/** The CLI's hold on a session, as `status` reports it. */
const CliStatusSchema = z
  .object({
    visiting: z.boolean(),
    /** When the last visit closed, as a timestamp; null while one is
     *  connected and before the first has closed. */
    lastVisit: z.number().nullable(),
  })
  .strict();

const InterruptResponseSchema = z.union([
  z.object({ type: z.literal("approve"), value: z.any().optional() }),
  z.object({ type: z.literal("reject"), value: z.string().optional() }),
]);

/** Where a held question came from, when another agent raised it. The
 *  run's own runtime set it, and `agency attach` shows it and remembers
 *  an answer by it. */
const InterruptSourceSchema = z.object({
  address: z.string().nullable(),
  groups: z.array(z.string()),
  connection: z.string().nullable(),
  name: z.string(),
  via: z.array(z.string()),
});

/** A held question: an interrupt as data, without its checkpoint. */
const SerializedInterruptSchema = z.object({
  type: z.literal("interrupt"),
  interruptId: z.string(),
  runId: z.string(),
  effect: z.string(),
  message: z.string(),
  data: z.any(),
  origin: z.string(),
  expectsValue: z.boolean().optional(),
  from: InterruptSourceSchema.optional(),
});

const HeldAnswerSchema = z
  .object({ interruptId: z.string(), response: InterruptResponseSchema })
  .strict();

export const HelloSchema = z
  .object({
    type: z.literal("hello"),
    program: z.string(),
    node: z.string(),
    pid: z.number().int().positive(),
  })
  .strict();

export const AttachMessageSchema = z.discriminatedUnion("type", [
  HelloSchema,
  z
    .object({
      type: z.literal("finished"),
      /** Optional: a node that returns nothing, or a run that threw, has
       *  no value, and JSON drops a key whose value is undefined. zod 4
       *  treats a plain `unknown` key as required. */
      value: z.unknown().optional(),
      /** Set when the run ended by throwing; `value` is then nothing. */
      error: z.string().optional(),
    })
    .strict(),
  z.object({ type: z.literal("refused"), reason: z.string() }).strict(),
  z.object({ type: z.literal("client"), kind: z.enum(CLIENT_KINDS) }).strict(),
  /** A request was answered by another party: `command` says how, in
   *  the activity line's words. Sent to the other parties when a reply
   *  is accepted, and to a party whose reply came too late. */
  z
    .object({
      type: z.literal("answered"),
      id: z.number().int().nonnegative(),
      by: z.enum(PARTY_KINDS),
      command: z.string(),
    })
    .strict(),
  /** Who is on the run, sent to every party when that changes. */
  z.object({ type: z.literal("parties"), terminal: z.boolean(), cli: z.boolean() }).strict(),
  z
    .object({
      type: z.literal("status"),
      terminal: z.boolean(),
      cli: CliStatusSchema.nullable(),
      /** Whether the driver is waiting on an answer: the program is
       *  stopped at a debug stop, or at a selector or prompt. */
      stopped: z.boolean(),
      /** Whether the program ended while the session was held, with the
       *  news waiting for the next visit. */
      finished: z.boolean(),
    })
    .strict(),
  z.object({ type: z.literal("pause") }).strict(),
  /** From a CLI visit: release the CLI's hold on the session. With no
   *  terminal attached the session ends and the program runs on. */
  z.object({ type: z.literal("detach") }).strict(),
  /** The run tells a watching client what it is holding. An empty list
   *  means nothing is held. */
  z.object({ type: z.literal("held"), questions: z.array(SerializedInterruptSchema) }).strict(),
  /** A watching client answers the held batch. */
  z.object({ type: z.literal("answers"), answers: z.array(HeldAnswerSchema) }).strict(),
  /** The run refuses a set of answers and says why. */
  z.object({ type: z.literal("answersRefused"), reason: z.string() }).strict(),
  z
    .object({
      type: z.literal("request"),
      id: z.number().int().nonnegative(),
      method: z.enum(REQUEST_METHODS),
      args: z.array(z.unknown()),
    })
    .strict(),
  z
    .object({
      type: z.literal("reply"),
      id: z.number().int().nonnegative(),
      result: z.unknown().optional(),
      error: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("notice"),
      method: z.enum(NOTICE_METHODS),
      args: z.array(z.unknown()),
    })
    .strict(),
]);

export type AttachMessage = z.infer<typeof AttachMessageSchema>;
export type Hello = z.infer<typeof HelloSchema>;
export type RequestMessage = Extract<AttachMessage, { type: "request" }>;
export type NoticeMessage = Extract<AttachMessage, { type: "notice" }>;
export type FinishedMessage = Extract<AttachMessage, { type: "finished" }>;
export type StatusMessage = Extract<AttachMessage, { type: "status" }>;
export type AnsweredMessage = Extract<AttachMessage, { type: "answered" }>;
export type PartiesMessage = Extract<AttachMessage, { type: "parties" }>;
export type HeldMessage = Extract<AttachMessage, { type: "held" }>;

/** A parsed JSON value as one of our messages, or null when it is not
 *  one. The sender is the other half of this package, so a bad message is
 *  a bug; the run side drops it and the UI side reports it through its
 *  `malformed` event. Neither throws across the channel. */
export function parseAttachMessage(message: unknown): AttachMessage | null {
  const parsed = AttachMessageSchema.safeParse(message);
  return parsed.success ? parsed.data : null;
}

const DebuggerCommandSchema = z.union([
  z.object({ type: z.enum(["step", "next", "stepIn", "stepOut", "continue", "rewind"]) }),
  z.object({ type: z.literal("checkpoint"), label: z.string().optional() }),
  z.object({ type: z.literal("set"), varName: z.string(), value: z.unknown() }),
  z.object({ type: z.literal("edit"), edits: checkpointEditsSchema }),
  z.object({ type: z.literal("dropEdits") }),
  z.object({ type: z.literal("approve") }),
  z.object({ type: z.literal("reject"), value: z.unknown().optional() }),
  z.object({ type: z.literal("resolve"), value: z.unknown() }),
  z.object({ type: z.literal("modify"), overrides: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal("stepBack") }),
  z.object({ type: z.literal("showCheckpoints") }),
  z.object({ type: z.literal("save"), path: z.string() }),
  z.object({ type: z.literal("load"), path: z.string() }),
  z.object({ type: z.literal("quit") }),
]);

/** These schemas are written by hand, so this ties each to the
 *  type it checks, in both directions: a command added to
 *  `DebuggerCommand` without a line here, or a field the type requires
 *  that the schema makes optional, fails to compile instead of ending
 *  every attached session the first time someone uses it. */
type SameShape<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const commandSchemaMatchesType: SameShape<
  z.infer<typeof DebuggerCommandSchema>,
  DebuggerCommand
> = true;
const responseSchemaMatchesType: SameShape<
  z.infer<typeof InterruptResponseSchema>,
  InterruptResponse
> = true;
const questionSchemaMatchesType: SameShape<
  z.infer<typeof SerializedInterruptSchema>,
  SerializedInterrupt
> = true;
const answerSchemaMatchesType: SameShape<z.infer<typeof HeldAnswerSchema>, HeldAnswer> = true;
void commandSchemaMatchesType;
void responseSchemaMatchesType;
void questionSchemaMatchesType;
void answerSchemaMatchesType;

/** What each request's reply must carry. The run side checks a reply
 *  against this before handing it to the driver, so a UI that answers
 *  with the wrong shape ends the session instead of crashing the
 *  program. */
export const REPLY_SCHEMAS = {
  render: z.void(),
  waitForCommand: DebuggerCommandSchema,
  showRewindSelector: z.number().nullable(),
  answerGuardTrip: InterruptResponseSchema,
  showCheckpointsPanel: z.void(),
  promptForNodeArgs: z.array(z.unknown()),
  promptForInput: z.string(),
};

/** Each reply schema must produce exactly what the matching `DebuggerIO`
 *  method returns, in both directions: a schema that is wider would let a
 *  wrong answer through, and one that is narrower (`showRewindSelector`
 *  without `.nullable()`) would end the session on a right one. */
type ReplySchemasMatch = {
  [M in RequestMethod]: SameShape<
    z.infer<(typeof REPLY_SCHEMAS)[M]>,
    Awaited<ReturnType<DebuggerIO[M]>>
  >;
};
const replySchemasMatchTypes: ReplySchemasMatch = {
  render: true,
  waitForCommand: true,
  showRewindSelector: true,
  answerGuardTrip: true,
  showCheckpointsPanel: true,
  promptForNodeArgs: true,
  promptForInput: true,
};
void replySchemasMatchTypes;
