// What the agent handler and its chat part both use to build a reply.
import type { z } from "zod";

/** A reply that is not JSON: the agent's picture. A listener sends `data`
 *  as it is, with `type` as the `Content-Type`. */
export type ReplyBytes = { type: string; data: Uint8Array };

export type AgentReply = {
  status: number;
  /** The reply as JSON. Null when the reply is `bytes`. */
  body: unknown;
  /** Set only on the reply to `GET /avatar` that has a picture. */
  bytes?: ReplyBytes;
};

/** The one sentence a caller gets when an interrupt was rejected. It is
 *  true whether a rule rejected it or nobody answered, and it names
 *  neither the effect nor which of the two happened. */
export const NOT_APPROVED = "The call was not approved.";

/** What a caller is sent when a run started but its reply could not be
 *  given: the reply could not be built, or the listener had already sent
 *  a 200 to keep the reply alive (`keptAliveReply.ts`). The reason goes
 *  to the log and never to the caller. */
export const COULD_NOT_ANSWER = { success: false, error: "The agent could not answer." };

export const reply = (status: number, body: unknown): AgentReply => ({ status, body });

/** A 200 whose body is bytes of the given type. */
export const bytesReply = (type: string, data: Uint8Array): AgentReply => ({
  status: 200,
  body: null,
  bytes: { type, data },
});

/** What a schema found wrong, with the place of each problem. */
export function issuesOf(error: z.ZodError): string {
  const issues = error.issues.map((issue) => {
    const where = issue.path.join(".");
    return where === "" ? issue.message : `${where}: ${issue.message}`;
  });
  return issues.join("; ");
}

/** A 400 that names what is wrong with the caller's own request. */
export const badRequest = (what: string, problem: string): AgentReply =>
  reply(400, { error: `${what}: ${problem}` });

export function errorText(error: unknown): string {
  return typeof error === "string" ? error : JSON.stringify(error);
}
