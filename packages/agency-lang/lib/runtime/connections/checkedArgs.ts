// The check both sides of a connection make on the arguments another
// agent sent for one of this program's functions: the serving side for a
// tool it offers, and the calling side for a tool it lends.
import type { z } from "zod";
import type { AgencyFunction } from "../agencyFunction.js";

export type CheckedArgs = { args: Record<string, unknown> } | { problem: string };

/** What a schema found wrong, with the place of each problem. */
export function issuesOf(error: z.ZodError): string {
  const issues = error.issues.map((issue) => {
    const where = issue.path.join(".");
    return where === "" ? issue.message : `${where}: ${issue.message}`;
  });
  return issues.join("; ");
}

/** The other agent's arguments under each parameter's own name, or what
 *  is wrong with them. Another agent wrote them, so they are checked
 *  before the function runs:
 *
 *  - An alias is renamed to its parameter, as it is for any call from
 *    outside the program.
 *  - A name the function does not take is refused. That includes an
 *    argument the program bound with `.partial(...)`, which the other
 *    agent must not set.
 *  - The values are checked against the function's own schema. */
export function checkedArgs(tool: AgencyFunction, sent: Record<string, unknown>): CheckedArgs {
  const params = tool.getUnboundParams();
  const args: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(sent)) {
    const param = params.find((each) => each.name === name || each.aliases?.includes(name));
    if (!param) {
      return { problem: `${name}: ${tool.name} takes no argument by that name` };
    }
    args[param.name] = value;
  }
  const schema = tool.toolDefinition?.schema as { safeParse?: unknown } | undefined;
  if (typeof schema?.safeParse !== "function") {
    return { args };
  }
  const checked = (schema as z.ZodType).safeParse(args);
  return checked.success ? { args } : { problem: issuesOf(checked.error) };
}
