// The only two functions that know both a tool's runtime description and
// its wire shape. Each copies fields by name, so a field added to the
// runtime type stays off the wire until someone adds it here and to
// `wireToolSchema`.
import type { CreatedToolDefinition } from "../../runtime/createdTool.js";
import type { WireTool } from "./messages.js";

export function toWireTool(definition: CreatedToolDefinition): WireTool {
  return {
    name: definition.name,
    description: definition.description,
    inputSchema: definition.inputSchema as WireTool["inputSchema"],
    params: definition.params.map((param) => ({
      name: param.name,
      hasDefault: param.hasDefault,
      variadic: param.variadic,
    })),
    destructive: definition.markers.destructive ?? false,
    idempotent: definition.markers.idempotent ?? false,
  };
}

export function fromWireTool(tool: WireTool): CreatedToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    params: tool.params.map((param) => ({
      name: param.name,
      hasDefault: param.hasDefault,
      variadic: param.variadic,
    })),
    markers: { destructive: tool.destructive, idempotent: tool.idempotent },
  };
}
