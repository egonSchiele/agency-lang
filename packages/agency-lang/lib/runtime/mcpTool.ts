/**
 * Turning a tool an MCP server offers into an Agency function. agency-lang's
 * `std::mcp` and the `@agency-lang/mcp` package both use this one adapter.
 * See docs/dev/agents/agent-mcp.md.
 */
import { z } from "zod";
import { AgencyFunction, type FuncParam } from "./agencyFunction.js";
import { isPlainObject } from "../utils/isPlainObject.js";
import { jsonSchemaTool, objectSchema, type ObjectSchema } from "./jsonSchemaTool.js";
import type { ResultFailure } from "./result.js";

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

/** An `McpCallTool` that may answer with a failure instead of sending the
 *  call. `std::mcp` returns one when the call was rejected. */
export type McpCallToolOrFailure = (
  ...call: Parameters<McpCallTool>
) => Promise<string | ResultFailure>;

/** The keywords that say where a schema's shared types live and how to read them. */
const SHARED_TYPE_KEYWORDS = ["$schema", "$defs", "definitions"];

/** Keywords that can let `null` through, whatever the property's `type` says. */
const MAY_ALLOW_NULL = [
  "anyOf",
  "oneOf",
  "allOf",
  "not",
  "$ref",
  "enum",
  "const",
  "if",
  "nullable",
];

/** Whether a property's schema allows `null`. A plain one-word `type` other
 *  than "null", such as `"string"`, does not, and most properties are like
 *  that, so zod reads only the rest. The agent builds its MCP tools again on
 *  every turn. A `$ref` can point at the tool's shared types, so they go
 *  along when the property has one. When zod cannot read the schema (it
 *  refuses `if`/`then`, for one) the answer is yes, so the server sees what
 *  the model wrote and can refuse it itself. */
function allowsNull(property: unknown, schema: ObjectSchema): boolean {
  if (!isPlainObject(property)) {
    return true;
  }
  const plainType = typeof property.type === "string" && property.type !== "null";
  if (plainType && !MAY_ALLOW_NULL.some((keyword) => keyword in property)) {
    return false;
  }
  const shared = JSON.stringify(property).includes('"$ref"') ? sharedTypes(schema) : {};
  try {
    return z.fromJSONSchema({ ...shared, ...property } as never).safeParse(null).success;
  } catch {
    // An unreadable schema is not an error here: the answer is yes, as above.
    return true;
  }
}

/** The parts of `schema` a `$ref` inside one of its properties can need. */
function sharedTypes(schema: ObjectSchema): Record<string, unknown> {
  return Object.fromEntries(
    SHARED_TYPE_KEYWORDS.filter((keyword) => schema[keyword] !== undefined).map((keyword) => [
      keyword,
      schema[keyword],
    ]),
  );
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
export function mcpToolToAgencyFunction(
  tool: McpTool,
  callTool: McpCallToolOrFailure,
): AgencyFunction {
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
