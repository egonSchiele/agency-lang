import type { AgencyFunction } from "../runtime/agencyFunction.js";
import type { WireTool } from "../runtime/connections/messages.js";
import { toWireTool } from "../runtime/connections/wireTool.js";
import { _describeLearnedFunctions } from "./learnFunctions.js";

/** One function's full description, as another agent is sent it: the
 *  serving side for a tool it offers, and the calling side for a tool it
 *  lends. Throws when the function has no schema a model can be given. */
export function describedTool(tool: AgencyFunction): WireTool {
  const definition = _describeLearnedFunctions([tool], [tool.name])[0];
  // The schema already leaves out an argument the program bound with
  // `.partial(...)`. The parameter list must leave it out too.
  const unbound = tool.getUnboundParams().map((param) => param.name);
  const params = definition.params.filter((param) => unbound.includes(param.name));
  return toWireTool({ ...definition, params });
}
