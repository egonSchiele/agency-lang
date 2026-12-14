import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { BACKENDS } from "../stdlib/modelBackend.js";

/** What `agency local serve` serves, as a JSON file, as `serve()` takes
 *  it, and, one model at a time, as the load route's body. One schema
 *  checks all three. */

/** The kinds a served model can be. A ControlNet is never served on its
 *  own, so it is not one of them. */
const SERVED_KINDS = ["chat", "embedding", "speech", "image", "vision"] as const;

const count = z.number().int().nonnegative();

/** The fields of one model to serve. `backend` says which backend runs it,
 *  and is read from the model's files when left out. `vlm` serves a chat
 *  model on mlx-vlm, so it reads images. The reply limits and
 *  `prefillStep` go to that model's own chat server. `maxContext` is a
 *  ceiling on a GGUF model's context (llama-server's `-c`); left out, the
 *  context is fit to memory. Kept apart from the
 *  refinement below, because zod cannot pick fields from a refined object
 *  and the load route picks its fields from these. */
const ModelEntryFields = z.strictObject({
  model: z.string().min(1),
  kind: z.enum(SERVED_KINDS).optional(),
  backend: z.enum(BACKENDS).optional(),
  vlm: z.boolean().optional(),
  lazy: z.boolean().optional(),
  draft: z.string().min(1).optional(),
  draftTokens: z.number().int().positive().optional(),
  reasoningBudget: count.optional(),
  hedgeLimit: count.optional(),
  repeatLimit: count.optional(),
  limitAnswers: z.boolean().optional(),
  prefillStep: z.number().int().positive().optional(),
  maxContext: z.number().int().positive().optional(),
});

/** One model to serve. */
export const ModelEntrySchema = ModelEntryFields.refine(
  (entry) => entry.draftTokens === undefined || entry.draft !== undefined,
  { message: "draftTokens needs a draft to guess with", path: ["draftTokens"] },
);

export type ServedModel = z.infer<typeof ModelEntrySchema>;

/** A server and the models it serves. A bare string in `models` is a model
 *  named with nothing else. `port` has no default here: the command line
 *  uses 8080, and `serve()` any free port. */
export const ServeConfigSchema = z.strictObject({
  port: z.number().int().min(0).max(65535).optional(),
  maxTokens: z.number().int().positive().optional(),
  // The ceiling for every GGUF model whose entry gives none.
  maxContext: z.number().int().positive().optional(),
  logPrompts: z.boolean().optional(),
  models: z
    .array(z.union([z.string().min(1), ModelEntrySchema]))
    .min(1, "name at least one model to serve"),
});

/** What `serve()` takes: the file's shape, before strings are entries. */
export type ServeConfigInput = z.input<typeof ServeConfigSchema>;

/** The schema the config is checked with, once each bare string is an
 *  entry. Checking entries directly, not through the union, keeps each
 *  error's path down to the field (`models[2].backend`). */
const NormalizedConfigSchema = ServeConfigSchema.extend({
  models: z.array(ModelEntrySchema).min(1, "name at least one model to serve"),
});

/** A bare string in `models` becomes `{ model }`. Anything else is left for
 *  the schema to judge. */
function entriesFromStrings(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || !("models" in raw) || !Array.isArray(raw.models)) {
    return raw;
  }
  const models = raw.models.map((entry: unknown) =>
    typeof entry === "string" ? { model: entry } : entry,
  );
  return { ...raw, models };
}

export type ServeConfig = {
  port?: number;
  maxTokens?: number;
  maxContext?: number;
  logPrompts?: boolean;
  models: ServedModel[];
};

/** The fields the load route takes. Every other field of an entry is
 *  refused there, so a field added to the entry later reaches HTTP only
 *  when it is added here on purpose. */
export const LoadEntrySchema = ModelEntryFields.pick({
  model: true,
  kind: true,
  backend: true,
  vlm: true,
  reasoningBudget: true,
  hedgeLimit: true,
  repeatLimit: true,
  limitAnswers: true,
  prefillStep: true,
});

/** One line per problem, as `<path>: <message>`. */
function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const where = issue.path
        .map((part) => (typeof part === "number" ? `[${part}]` : `.${String(part)}`))
        .join("")
        .replace(/^\./, "");
      const keys =
        "keys" in issue && Array.isArray(issue.keys) ? ` (${issue.keys.join(", ")})` : "";
      return `${where === "" ? "(top)" : where}: ${issue.message}${keys}`;
    })
    .join("\n");
}

/** A model given as a path is taken from `baseDir`; a name or a repo id is
 *  left alone. */
function resolveModelPath(model: string, baseDir: string): string {
  if (model === "~" || model.startsWith("~/")) {
    return path.join(os.homedir(), model.slice(1));
  }
  if (model.startsWith("./") || model.startsWith("../")) {
    return path.resolve(baseDir, model);
  }
  return model;
}

/** Checks a config and returns it with every model an entry and every model
 *  path absolute. Throws an Error listing each problem with its path. */
export function parseServeConfig(raw: unknown, baseDir: string): ServeConfig {
  const parsed = NormalizedConfigSchema.safeParse(entriesFromStrings(raw));
  if (!parsed.success) {
    throw new Error(`The serve config is not valid:\n${describeIssues(parsed.error)}`);
  }
  const models = parsed.data.models.map((entry) => ({
    ...entry,
    model: resolveModelPath(entry.model, baseDir),
  }));
  return { ...parsed.data, models };
}

/** Reads a serve config file. Paths in it are taken from its folder. */
export function readServeConfig(file: string): ServeConfig {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new Error(`Cannot read the serve config ${file}: ${(err as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`The serve config ${file} is not JSON: ${(err as Error).message}`);
  }
  try {
    return parseServeConfig(raw, path.dirname(path.resolve(file)));
  } catch (err) {
    throw new Error(`${file}: ${(err as Error).message}`);
  }
}

/** Checks the load route's body. Throws an Error naming each problem. */
export function checkLoadEntry(raw: unknown): ServedModel {
  const parsed = LoadEntrySchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`The model to load is not valid:\n${describeIssues(parsed.error)}`);
  }
  return parsed.data;
}
