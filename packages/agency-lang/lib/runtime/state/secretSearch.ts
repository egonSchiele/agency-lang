/**
 * The last check before a checkpoint exists: does it hold the text of a
 * global secret?
 *
 * A secret is kept out of a checkpoint by the mark its copies carry
 * (`shadowMetadata.ts`). A copy the mark did not follow is saved as plain
 * text: `"Bearer ${KEY}"`, `KEY.trim()`, a value a TypeScript function
 * returned, a message sent to a model. Nothing at the copy can tell. So
 * the finished checkpoint is searched for each secret's text, and a
 * checkpoint that holds one is refused.
 *
 * This is a check and not the protection. It cannot find a copy that was
 * changed (`KEY.toUpperCase()`), and it cannot put a value back on resume.
 * The marks do the work. The search turns a copy they missed from a silent
 * leak into an error. See docs/dev/runtime/global-secrets.md.
 */

/** A secret the run holds: its name, for the error, and its text. */
export type HeldSecret = { name: string; text: string };

/** Where a secret's text was found. `path` names the place in the
 *  checkpoint and never holds the text itself. */
export type SecretFound = { name: string; path: string };

function pathText(path: (string | number)[]): string {
  return path
    .map((part, index) => {
      if (typeof part === "number") {
        return `[${part}]`;
      }
      return index === 0 ? part : `.${part}`;
    })
    .join("");
}

function secretIn(text: string, secrets: HeldSecret[]): HeldSecret | undefined {
  return secrets.find((secret) => text.includes(secret.text));
}

/**
 * The first place in `json` whose text contains a secret's text, or
 * undefined. `json` is a checkpoint's own data: records, lists, and plain
 * values, with no cycles. Record keys are searched too, since a program
 * can use a secret as one.
 */
export function findSecretText(json: unknown, secrets: HeldSecret[]): SecretFound | undefined {
  const searched = secrets.filter((secret) => secret.text.length > 0);
  if (searched.length === 0) {
    return undefined;
  }
  // A list of work to do, not recursion: a checkpoint can be deep.
  const pending: { value: unknown; path: (string | number)[] }[] = [{ value: json, path: [] }];
  while (pending.length > 0) {
    const { value, path } = pending.pop()!;
    if (typeof value === "string") {
      const found = secretIn(value, searched);
      if (found !== undefined) {
        return { name: found.name, path: pathText(path) };
      }
      continue;
    }
    if (typeof value !== "object" || value === null) {
      continue;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => pending.push({ value: item, path: [...path, index] }));
      continue;
    }
    for (const key of Object.keys(value)) {
      const found = secretIn(key, searched);
      if (found !== undefined) {
        return { name: found.name, path: `${pathText(path)} (a field name)` };
      }
      pending.push({ value: (value as Record<string, unknown>)[key], path: [...path, key] });
    }
  }
  return undefined;
}

/** The error for a checkpoint that holds a secret's text. */
export function secretTextError(found: SecretFound): Error {
  return new Error(
    `Cannot save a checkpoint: ${found.path} holds the text of the secret ${found.name}. ` +
      `Only a direct copy of a secret is left out of a checkpoint. ` +
      `A value built from it (such as "Bearer \${${found.name}}" or ${found.name}.trim()), a value a TypeScript function returned, ` +
      `and a message sent to a model are saved as written. ` +
      `Build the whole value inside the secret's function, and keep it out of prompts.`,
  );
}
