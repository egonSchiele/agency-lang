// Named policies: plain policy files in `<agent home>/policies/<id>.json`,
// each with an optional name and description in `<id>.meta.json` beside
// it. The meta file is kept apart so the policy file stays a policy any
// Agency version reads. `--policy <id>` finds one; a front-end such as
// Perry lets a session link to one. The built-in policies guard the folder
// as they guard policy.json. See docs/dev/agents/approval-policies.md,
// "Named policies".
import path from "#path";
import { builtinPolicyNames } from "../runtime/builtinPolicies.js";
import { currentHost } from "../runtime/currentHost.js";
import { validatePolicy, type Policy } from "../runtime/policy.js";
import { failure, success, type Result } from "../types/result.js";

/** The folder under the agent home that holds the named policies. */
export const POLICIES_DIR = "policies";

/** A named policy. `file` is the policy file's path. A name or a
 *  description that was never set, or a meta file that can't be read, is
 *  null. */
export type LibraryPolicy = {
  id: string;
  name: string | null;
  description: string | null;
  file: string;
};

/** Kept out of library ids: the built-in names, which `--policy` resolves
 *  first, and `default`, which means policy.json. */
const RESERVED_ID = "default";
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_ID_LENGTH = 40;
const MAX_CREATE_ATTEMPTS = 1000;
const POLICY_SUFFIX = ".json";
const META_SUFFIX = ".meta.json";
const FILE_MODE = 0o600;

function isReserved(id: string): boolean {
  return id === RESERVED_ID || builtinPolicyNames().includes(id);
}

function isLibraryId(id: string): boolean {
  return ID_PATTERN.test(id) && !isReserved(id);
}

function policyTarget(id: string): string {
  return `${POLICIES_DIR}/${id}${POLICY_SUFFIX}`;
}

function metaTarget(id: string): string {
  return `${POLICIES_DIR}/${id}${META_SUFFIX}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The policy file of library policy `id`. Fails for an id that is not a
 *  plain lowercase name, or that is reserved. */
export function _libraryPolicyFile(args: { home: string; id: string }): Result<string> {
  if (!isLibraryId(args.id)) {
    return failure(`"${args.id}" is not a policy id.`);
  }
  return success(path.join(args.home, policyTarget(args.id)));
}

/** The policy file of library policy `id` when there is one, or null:
 *  for an id that is not valid, and for one with no file. */
export async function _findLibraryPolicy(args: {
  home: string;
  id: string;
}): Promise<string | null> {
  if (!isLibraryId(args.id)) {
    return null;
  }
  try {
    return (await exists(args.home, args.id)) ? path.join(args.home, policyTarget(args.id)) : null;
  } catch {
    return null;
  }
}

type Meta = { name: string | null; description: string | null };

const NO_META: Meta = { name: null, description: null };

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

async function readMeta(home: string, id: string): Promise<Meta> {
  const host = currentHost();
  try {
    const root = await host.files.root(home);
    if ((await host.files.stat(root, metaTarget(id))) === null) {
      return NO_META;
    }
    const parsed: unknown = JSON.parse(await host.files.readText(root, metaTarget(id)));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return NO_META;
    }
    const fields = parsed as Record<string, unknown>;
    return { name: textOrNull(fields.name), description: textOrNull(fields.description) };
  } catch {
    return NO_META;
  }
}

/** Writes the meta file, leaving out a blank name or description. With
 *  neither, the meta file is removed. */
async function writeMeta(args: { home: string; id: string; name: string; description: string }) {
  const host = currentHost();
  const root = await host.files.root(args.home);
  const meta: Record<string, string> = {};
  const name = textOrNull(args.name);
  const description = textOrNull(args.description);
  if (name !== null) meta.name = name;
  if (description !== null) meta.description = description;
  if (Object.keys(meta).length === 0) {
    if ((await host.files.stat(root, metaTarget(args.id))) !== null) {
      await host.files.remove(root, metaTarget(args.id));
    }
    return;
  }
  await host.files.writeText(root, metaTarget(args.id), JSON.stringify(meta, null, 2) + "\n", {
    fileMode: FILE_MODE,
    makeFolders: true,
  });
}

function sortKey(entry: LibraryPolicy): string {
  return (entry.name ?? entry.id).toLowerCase();
}

/** Every named policy, by name (or id, when it has none), ignoring case.
 *  No folder is no policies. Meta files and files whose names are not ids
 *  are skipped. */
export async function _listLibraryPolicies(home: string): Promise<Result<LibraryPolicy[]>> {
  const host = currentHost();
  try {
    const root = await host.files.root(home);
    if ((await host.files.stat(root, POLICIES_DIR)) === null) {
      return success([]);
    }
    const entries = await host.files.list(root, POLICIES_DIR);
    const ids = entries
      .filter((entry) => entry.type === "file" && entry.name.endsWith(POLICY_SUFFIX))
      .filter((entry) => !entry.name.endsWith(META_SUFFIX))
      .map((entry) => entry.name.slice(0, -POLICY_SUFFIX.length))
      .filter(isLibraryId);
    const listed = await Promise.all(
      ids.map(async (id) => ({
        id,
        ...(await readMeta(home, id)),
        file: path.join(home, policyTarget(id)),
      })),
    );
    return success(listed.sort((left, right) => sortKey(left).localeCompare(sortKey(right))));
  } catch (error) {
    return failure(
      `Could not list the policies in ${path.join(home, POLICIES_DIR)}: ${messageOf(error)}`,
    );
  }
}

/** The id a name gives: lowercase, each run of anything else as one `-`,
 *  at most 40 characters. A name with nothing left is `policy`. */
function baseId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, MAX_ID_LENGTH)
    .replace(/-+$/, "");
  return slug === "" ? "policy" : slug;
}

/** The `attempt`th id to try for `base`: `base`, then `base-2`, `base-3`,
 *  and so on, cut so the whole id stays within 40 characters. */
function candidateId(base: string, attempt: number): string {
  if (attempt === 1) {
    return base;
  }
  const suffix = `-${attempt}`;
  return `${base.slice(0, MAX_ID_LENGTH - suffix.length).replace(/-+$/, "")}${suffix}`;
}

/** Writes `content` as library policy `id` if no file has that id. False
 *  when one does. The write never replaces a file, so one made between a
 *  check and the write is never written over. */
async function createIfFree(home: string, id: string, content: string): Promise<boolean> {
  const host = currentHost();
  const root = await host.files.root(home);
  try {
    await host.files.writeText(root, policyTarget(id), content, {
      mode: "create-only",
      fileMode: FILE_MODE,
      makeFolders: true,
    });
    return true;
  } catch (error) {
    if ((await host.files.stat(root, policyTarget(id))) !== null) {
      return false;
    }
    throw error;
  }
}

/** Saves `policy` as a new named policy, with an id made from `name`. A
 *  policy that is not valid is refused, and nothing is written. `avoid`
 *  lists ids the caller still links to, such as a deleted policy's that
 *  sessions name: a new policy under that id would put them on rules no
 *  one picked for them. */
export async function _createLibraryPolicy(args: {
  home: string;
  name: string;
  description: string;
  policy: Policy;
  avoid?: string[];
}): Promise<Result<LibraryPolicy>> {
  const { home, name, description, policy, avoid = [] } = args;
  const valid = validatePolicy(policy);
  if (!valid.success) {
    return failure(`That is not a valid policy: ${valid.error}`);
  }
  const content = JSON.stringify(policy, null, 2) + "\n";
  const base = baseId(name);
  try {
    for (let attempt = 1; attempt <= MAX_CREATE_ATTEMPTS; attempt++) {
      const id = candidateId(base, attempt);
      if (isReserved(id) || avoid.includes(id) || !(await createIfFree(home, id, content))) {
        continue;
      }
      await writeMeta({ home, id, name, description });
      const meta = await readMeta(home, id);
      return success({ id, ...meta, file: path.join(home, policyTarget(id)) });
    }
    return failure(`Could not find a free id for "${name}".`);
  } catch (error) {
    return failure(`Could not save the policy: ${messageOf(error)}`);
  }
}

async function exists(home: string, id: string): Promise<boolean> {
  const host = currentHost();
  return (await host.files.stat(await host.files.root(home), policyTarget(id))) !== null;
}

/** Sets a named policy's name and description. The policy file is left as
 *  it is. A blank name or description is removed. */
export async function _describeLibraryPolicy(args: {
  home: string;
  id: string;
  name: string;
  description: string;
}): Promise<Result<null>> {
  if (!isLibraryId(args.id)) {
    return failure(`"${args.id}" is not a policy id.`);
  }
  try {
    if (!(await exists(args.home, args.id))) {
      return failure(`No policy ${args.id}.`);
    }
    await writeMeta(args);
    return success(null);
  } catch (error) {
    return failure(`Could not describe policy ${args.id}: ${messageOf(error)}`);
  }
}

/** Removes a named policy and its meta file. */
export async function _removeLibraryPolicy(args: {
  home: string;
  id: string;
}): Promise<Result<null>> {
  if (!isLibraryId(args.id)) {
    return failure(`"${args.id}" is not a policy id.`);
  }
  const host = currentHost();
  try {
    const root = await host.files.root(args.home);
    if ((await host.files.stat(root, policyTarget(args.id))) === null) {
      return failure(`No policy ${args.id}.`);
    }
    await host.files.remove(root, policyTarget(args.id));
    if ((await host.files.stat(root, metaTarget(args.id))) !== null) {
      await host.files.remove(root, metaTarget(args.id));
    }
    return success(null);
  } catch (error) {
    return failure(`Could not remove policy ${args.id}: ${messageOf(error)}`);
  }
}
