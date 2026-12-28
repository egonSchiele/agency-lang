/**
 * Which payload fields an "always approve when" policy rule pins, per
 * effect. Filled by generated code: each `effect` declaration carrying an
 * `@always` / `@alwaysUnder` tag compiles to one `__registerAlwaysScope`
 * call at module JS-load. Read by `std::policy` when it builds a scoped
 * rule and when it decides whether to offer the option at all.
 *
 * Process-wide and derived from code, like `crossModuleInitRegistry.ts`.
 * Never checkpointed: a resume re-imports the modules and re-registers.
 * An interrupt that pauses carries a copy of its own effect's scope, for a
 * program that connected to this one and never imports those modules.
 */

import { LEGAL_IDENTIFIER } from "@/utils/identifier.js";

/** One payload field a rule pins. `matchSubpaths` pins a folder and
 *  everything below it (`@alwaysUnder`). `matchPrefix` pins the leading
 *  items of a list, and the prompt asks how many (`@alwaysPrefix`). At
 *  most one of the two is true. */
export type ScopedField = { field: string; matchSubpaths: boolean; matchPrefix?: boolean };

// Null prototype: effect names are user-controlled strings.
const scopes: Record<string, ScopedField[]> = Object.create(null);

function includesField(fields: ScopedField[], wanted: ScopedField): boolean {
  return fields.some(
    (field) =>
      field.field === wanted.field &&
      field.matchSubpaths === wanted.matchSubpaths &&
      (field.matchPrefix === true) === (wanted.matchPrefix === true),
  );
}

/** Same fields, in any order. The typechecker and the registry share this
 *  so "these two declarations agree" means one thing. */
export function sameScopedFields(a: ScopedField[], b: ScopedField[]): boolean {
  return a.length === b.length && a.every((field) => includesField(b, field));
}

function describe(fields: ScopedField[]): string {
  return `[${fields.map((field) => field.field).join(", ")}]`;
}

function copyOf(fields: ScopedField[]): ScopedField[] {
  return fields.map((field) => ({ ...field }));
}

function isScopedField(value: unknown): value is ScopedField {
  const candidate = value as {
    field?: unknown;
    matchSubpaths?: unknown;
    matchPrefix?: unknown;
  } | null;
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof candidate.field === "string" &&
    typeof candidate.matchSubpaths === "boolean" &&
    (candidate.matchPrefix === undefined || typeof candidate.matchPrefix === "boolean") &&
    !(candidate.matchSubpaths && candidate.matchPrefix === true)
  );
}

/**
 * Take a scope that arrived from a subprocess with one of its interrupts.
 * The child is untrusted, so this never throws and never replaces a scope
 * this process already holds from its own compiled declarations: it fills
 * a gap only. A malformed value is ignored. The prompt still shows the
 * exact fields any rule would pin, and a scope whose fields the payload
 * lacks yields no rule at all (see `buildScopedMatch` in std::policy).
 */
export function adoptAlwaysScope(effect: string, fields: unknown): void {
  const known = scopes[effect] !== undefined;
  const wellFormed = Array.isArray(fields) && fields.every(isScopedField);
  if (known || !wellFormed) {
    return;
  }
  __registerAlwaysScope(effect, fields);
}

/** The most fields another agent's scope may name. The standard library's
 *  longest has far fewer. */
const MAX_SENT_FIELDS = 32;

/** Names a rule does not read from the interrupt's data (`matchesRule` in
 *  policy.ts), or that cannot be an ordinary key of a rule. */
const UNPINNABLE_FIELDS = ["origin", "message", "__proto__"];

/** Whether another agent may name this field. Only a bare identifier, which
 *  is all an `@always` tag accepts: the prompt shows the name to a person,
 *  and a name such as `bookId = B, chapterId` or one that holds a
 *  zero-width space would read as other fields than the rule pins. It
 *  also leaves out the `from.` keys. */
function isPinnableName(field: string): boolean {
  return LEGAL_IDENTIFIER.test(field) && !UNPINNABLE_FIELDS.includes(field);
}

/**
 * The scope another agent sent with its interrupt, or `[]` when it cannot be
 * used as sent. Never part of it: a rule that pins fewer fields covers more
 * than the agent's effect says it should. It is returned and never
 * registered, because the registry is one for the whole process and this
 * scope is for one agent's interrupt.
 *
 * At most one field may be a prefix field. The prompt asks how much of one
 * list to pin and shows that list alone, so a second would be cut the same
 * way without being shown.
 */
export function scopeSentByAgent(sent: unknown): ScopedField[] {
  const wellFormed =
    Array.isArray(sent) && sent.length <= MAX_SENT_FIELDS && sent.every(isScopedField);
  if (!wellFormed) {
    return [];
  }
  const names = sent.map((field) => field.field);
  const distinct = names.every((name, index) => names.indexOf(name) === index);
  const onePrefix = sent.filter((field) => field.matchPrefix === true).length <= 1;
  return distinct && onePrefix && names.every(isPinnableName) ? copyOf(sent) : [];
}

export function __registerAlwaysScope(effect: string, fields: ScopedField[]): void {
  // An empty scope says nothing, so it cannot contradict a scope already
  // registered.
  if (fields.length === 0) {
    return;
  }
  const existing = scopes[effect] ?? [];
  if (sameScopedFields(existing, fields)) {
    return;
  }
  if (existing.length > 0) {
    throw new Error(
      `Effect '${effect}' registered two different @always scopes: ${describe(existing)} and ${describe(fields)}`,
    );
  }
  scopes[effect] = copyOf(fields);
}

export function alwaysScopeFor(effect: string): ScopedField[] {
  return copyOf(scopes[effect] ?? []);
}

export function allAlwaysScopes(): Record<string, ScopedField[]> {
  return Object.fromEntries(Object.keys(scopes).map((effect) => [effect, alwaysScopeFor(effect)]));
}
