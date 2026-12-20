/**
 * Turning a tool an MCP server offers into an Agency function. agency-lang's
 * `std::mcp` and the `@agency-lang/mcp` package both use this one adapter.
 * See docs/dev/agents/agent-mcp.md.
 */
import { z } from "zod";
import { AgencyFunction, type FuncParam } from "./agencyFunction.js";
import { jsonSchemaTool, objectSchema, type ObjectSchema } from "./jsonSchemaTool.js";

/** A tool as an MCP server lists it. `name` is `<server>__<tool>`. */
export type McpTool = {
  name: string;
  description: string;
  serverName: string;
  inputSchema: Record<string, unknown>;
  __mcpTool: true;
};

/** Sends one call to a server. `tool` is the server's own name for the tool. */
export type McpCallTool = (
  server: string,
  tool: string,
  args: Record<string, unknown>,
) => Promise<string>;

/** The keywords that say where a schema's shared types live and how to read them. */
const SHARED_TYPE_KEYWORDS = ["$schema", "$defs", "definitions"];

/** Whether a property's schema allows `null`. A `$ref` can point at the
 *  tool's shared types, so they go along. When zod cannot read the schema
 *  (it refuses `if`/`then`, for one) the answer is yes, so the server sees
 *  what the model wrote and can refuse it itself. */
function allowsNull(property: unknown, schema: ObjectSchema): boolean {
  if (typeof property !== "object" || property === null) {
    return true;
  }
  const shared = Object.fromEntries(
    SHARED_TYPE_KEYWORDS.filter((keyword) => schema[keyword] !== undefined).map((keyword) => [
      keyword,
      schema[keyword],
    ]),
  );
  try {
    return z.fromJSONSchema({ ...shared, ...property } as never).safeParse(null).success;
  } catch {
    // An unreadable schema is not an error here: the answer is yes, as above.
    return true;
  }
}

/** One Agency parameter for one of the tool's properties. A property the
 *  tool does not require has a default, so the model may leave it out. */
function paramFor(name: string, schema: ObjectSchema): FuncParam {
  return {
    name,
    hasDefault: !schema.required.includes(name),
    defaultValue: undefined,
    variadic: false,
    acceptsNull: allowsNull(schema.properties[name], schema),
  };
}

/** The tool as an Agency function that sends each call through `callTool`.
 *  Only the arguments the caller gave are sent. */
export function mcpToolToAgencyFunction(tool: McpTool, callTool: McpCallTool): AgencyFunction {
  const prefix = `${tool.serverName}__`;
  if (!tool.name.startsWith(prefix)) {
    throw new Error(`Invalid MCP tool name "${tool.name}": expected prefix "${prefix}"`);
  }
  const serverToolName = tool.name.slice(prefix.length);
  const schema = objectSchema(tool.inputSchema);
  const fn: AgencyFunction = new AgencyFunction({
    name: tool.name,
    module: `mcp:${tool.serverName}`,
    // The run comes first, as for every AgencyFunction body. The tool's own
    // arguments follow, one per parameter.
    fn: (_run, ...resolved) =>
      callTool(tool.serverName, serverToolName, fn.namedArguments(resolved)),
    params: Object.keys(schema.properties).map((name) => paramFor(name, schema)),
    toolDefinition: {
      name: tool.name,
      description: tool.description,
      schema: jsonSchemaTool(tool.inputSchema),
    },
  });
  return fn;
}
