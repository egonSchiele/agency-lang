/**
 * A tool schema written as plain JSON Schema, such as an MCP server's. smoltalk
 * reads a tool's schema with `toJSONSchema()`, which a zod schema has, so a
 * plain one is wrapped to have it too.
 */
import { isPlainObject } from "../utils/isPlainObject.js";

/** An object schema as JSON Schema, with `properties` and `required` always present. */
export type ObjectSchema = Record<string, unknown> & {
  properties: Record<string, unknown>;
  required: string[];
};

/** `schema` with its optional parts filled in, as JSON Schema says: no
 *  `properties` is none, and no `required` list means nothing is required. */
export function objectSchema(schema: Record<string, unknown>): ObjectSchema {
  const properties = schema.properties;
  const required = schema.required;
  return {
    ...schema,
    properties: isPlainObject(properties) ? properties : {},
    required: Array.isArray(required) ? required.filter((name) => typeof name === "string") : [],
  };
}

/** A plain JSON Schema that smoltalk can read as a tool's schema. */
export function jsonSchemaTool(schema: Record<string, unknown>): Record<string, unknown> {
  return { ...schema, toJSONSchema: () => schema };
}

/** Whether a tool schema is a wrapped plain JSON Schema rather than a zod one. */
export function isJsonSchemaTool(
  schema: unknown,
): schema is { toJSONSchema: () => Record<string, unknown> } {
  return (
    isPlainObject(schema) &&
    typeof schema.toJSONSchema === "function" &&
    !("shape" in schema) &&
    !("_zod" in schema)
  );
}

/** The schema of a tool after some of its parameters are bound: the bound
 *  ones leave `properties` and `required`, so the model is not asked for them. */
export function withoutParameters(
  schema: Record<string, unknown>,
  bound: string[],
): Record<string, unknown> {
  const filled = objectSchema(schema);
  const properties = Object.fromEntries(
    Object.entries(filled.properties).filter(([name]) => !bound.includes(name)),
  );
  return {
    ...schema,
    properties,
    required: filled.required.filter((name) => !bound.includes(name)),
  };
}
