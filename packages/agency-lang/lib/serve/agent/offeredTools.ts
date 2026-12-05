import { AgencyFunction } from "../../runtime/agencyFunction.js";

/** The name the chat endpoint is reached under, so no tool may have it. */
export const CHAT_TOOL_NAME = "chat";

/** The functions a `tools` node returned, or the reason they cannot be
 *  offered. The value comes from the program, by way of the copy every
 *  node result goes through, so nothing about it is assumed. */
export function checkOffered(value: unknown): { tools: AgencyFunction[] } | { problem: string } {
  if (!Array.isArray(value)) {
    return { problem: "the `tools` node did not return a list" };
  }
  const tools: AgencyFunction[] = [];
  for (const [index, entry] of value.entries()) {
    if (!AgencyFunction.isAgencyFunction(entry)) {
      return { problem: `entry ${index} of the list from \`tools\` is not a function` };
    }
    if (entry.name === CHAT_TOOL_NAME) {
      return {
        problem: `the \`tools\` node returned a function named "${CHAT_TOOL_NAME}", which is the name of the chat endpoint`,
      };
    }
    if (tools.some((tool) => tool.name === entry.name)) {
      return { problem: `the \`tools\` node returned two functions named "${entry.name}"` };
    }
    tools.push(entry);
  }
  return { tools };
}
