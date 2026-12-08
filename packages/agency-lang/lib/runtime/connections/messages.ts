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

export const connectRequestSchema = z
  .object({
    name: z.string(),
    key: z.string().optional(),
    callback: z.string().optional(),
  })
  .strict();
export type ConnectRequest = z.infer<typeof connectRequestSchema>;

export const connectReplySchema = z.object({
  agency: z.number().int().positive(),
  id: z.string(),
  secret: z.string(),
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

export const callReplySchema = z.union([
  z.object({ success: z.literal(true), value: z.unknown() }),
  z.object({ success: z.literal(false), error: z.string() }),
]);
export type CallReply = z.infer<typeof callReplySchema>;

/** Strict, so a caller cannot send earlier messages: the offering side's
 *  own copy of the conversation is the only one. */
export const chatRequestSchema = z.object({ message: z.string() }).strict();
export type ChatRequest = z.infer<typeof chatRequestSchema>;

export const errorReplySchema = z.object({ error: z.string() });
export type ErrorReply = z.infer<typeof errorReplySchema>;
