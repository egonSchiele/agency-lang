import { AgencyFunction } from "./agencyFunction.js";

/** The JSON Schema of what the function returns when it succeeds, from
 *  the zod schema the compiler emitted for its return type. Null when the
 *  function declares no return type, or one JSON Schema cannot express.
 *  A schema that still cannot be converted gives null and does not throw:
 *  a caller that describes many functions must not fail on one. */
export function returnSchemaOf(tool: unknown): unknown | null {
  if (!AgencyFunction.isAgencyFunction(tool) || tool.returnSchema === null) {
    return null;
  }
  const schema = tool.returnSchema() as { toJSONSchema?: () => unknown } | null;
  if (typeof schema?.toJSONSchema !== "function") {
    return null;
  }
  try {
    return schema.toJSONSchema();
  } catch {
    return null;
  }
}
