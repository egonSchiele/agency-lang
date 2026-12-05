// What the agent handler and its chat part both use to build a reply.
import type { z } from "zod";

export type AgentReply = { status: number; body: unknown };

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
