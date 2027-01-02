// The record `compile` returns and `run` takes. It holds JavaScript, and the
// program between the two can change it, so `compile` signs it and `run`
// refuses a record whose signature does not match. See "Compiled programs" in
// docs/dev/runtime/checkpoint-integrity.md.
import { z } from "zod";
import { canonicalize } from "@/utils/canonicalize.js";
import type { CompileResult } from "../compiler/compile.js";
import type { Host } from "../host/host.js";
import { makePrivateDir, mkdir, root } from "../host/node/nodeFiles.js";
import { agencyHomeDir, signingKeyDir, signingKeysIn } from "./agencyHome.js";
import { keptKey, newKey, readKeptKey, saveKey } from "./keptKey.js";
import { resolveKey, resolveOldKeys, signatureMatches, signText } from "./signing.js";
import { isContained } from "./subprocessRunInfo.js";

const DOMAIN = "agency.compiled-program.v1";
const KEY_NAME = "compiled-programs";
const KEPT_KEY_LENGTH = newKey().length;

/** Every field `run` uses. A field that is not here is dropped from the copy
 *  `verifiedProgram` returns, so nothing unsigned reaches a child. */
const programSchema = z.object({
  moduleId: z.string(),
  code: z.string(),
  /** The other modules of a program of several files, by relative path. */
  modules: z.record(z.string(), z.string()).optional(),
  /** Where the entry script sits among `modules`. */
  entryPath: z.string().optional(),
  /** The absolute compiled paths of the trusted modules this program loads,
   *  sorted; empty when it loads none. Shown in the `std::run` interrupt,
   *  and checked to exist before the fork. */
  trustedModules: z.array(z.string()),
  signature: z.string(),
});

export type CompiledProgramValue = z.infer<typeof programSchema>;

type UnsignedProgram = Omit<CompiledProgramValue, "signature">;
type CompileSuccess = Extract<CompileResult, { success: true }>;
type KeyHost = Pick<Host, "settings" | "system">;

/** The record for a program that just compiled, signed. The only place one is
 *  built, so a new way to compile cannot forget the signature. */
export function compiledProgram(result: CompileSuccess, host: KeyHost): CompiledProgramValue {
  const program: UnsignedProgram = {
    moduleId: result.moduleId,
    code: result.code,
    modules: result.modules,
    entryPath: result.entryPath,
    trustedModules: result.trustedModules ?? [],
  };
  const { signWith } = programKeys(host);
  return { ...program, signature: signText(DOMAIN, canonicalize(program), signWith) };
}

/** A copy of `value` that is safe to run, or a throw when `compile` did not
 *  make it. The copy is plain data and is taken before the check: `value`
 *  can hold a `toJSON` that shows the check one program and a later reader
 *  another. Use the copy from then on, never `value`. */
export function verifiedProgram(value: unknown, host: KeyHost): CompiledProgramValue {
  const copy: unknown = JSON.parse(JSON.stringify(value) ?? "null");
  const parsed = programSchema.safeParse(copy);
  if (!parsed.success) {
    throw new Error(NOT_SIGNED);
  }
  const { signature, ...program } = parsed.data;
  if (!signatureMatches(DOMAIN, canonicalize(program), signature, programKeys(host).accept)) {
    throw new Error(isContained() ? NOT_COMPILED_HERE : WRONG_SIGNATURE);
  }
  return parsed.data;
}

const NOT_SIGNED =
  "run() takes only a program that compile() returned, and this one has no signature. " +
  "If an older version of Agency made it, compile it again, or learn the tool again.";

/** Another program's key signed it, or it was changed. */
const NOT_COMPILED_HERE =
  "This program runs in its host's sandbox, so run() takes only a program it compiled itself. " +
  "Pass it the source of the other program, and compile that here.";

const WRONG_SIGNATURE =
  "run() takes only a program exactly as compile() returned it, and this one doesn't match its signature. " +
  "If it was compiled on another machine, set the same AGENCY_CHECKPOINT_KEY on both. " +
  "Otherwise compile it again, or learn the tool again.";

type ProgramKeys = {
  signWith: string;
  /** Every key whose signature passes. */
  accept: string[];
};

/** `AGENCY_CHECKPOINT_KEY` when it is set, and otherwise the key kept in the
 *  Agency home. Read on every call: a server that runs many projects in one
 *  process sets each project's variables per request. */
function programKeys(host: KeyHost): ProgramKeys {
  const configured = resolveKey(host.settings);
  const retired = resolveOldKeys(host.settings);
  if (configured === null) {
    const own = ownKey(host);
    return { signWith: own, accept: [own, ...retired] };
  }
  // The kept key still passes, so a program saved before the variable was
  // first set can still run.
  return { signWith: configured, accept: [configured, ...retired, ...keptKeys(host)] };
}

const CHILD_KEY_DOMAIN = "agency.child-key.v1";

/** Keep a key for a child program in `childHome`, its own Agency home. It is
 *  made from this process's key and the child's session id, so a child that
 *  pauses and is resumed can still run what it compiled before. The child
 *  can't work out this process's key from it, so a program the child signs
 *  doesn't pass here. */
export function keepChildKey(host: KeyHost, childHome: string, sessionId: string): void {
  const key = signText(CHILD_KEY_DOMAIN, sessionId, programKeys(host).signWith);
  const childKeys = signingKeysIn(childHome);
  makePrivateDir(childHome);
  makePrivateDir(childKeys);
  saveKey(childKeys, KEY_NAME, key.slice(0, KEPT_KEY_LENGTH));
}

/** This process's own key, for when no key can be kept. */
const processKey = newKey();
let warnedAboutKey = false;

/** The key kept in the Agency home, made on first use. Compiling must not
 *  fail where that folder cannot be written, so there the key lasts as long
 *  as the process. */
function ownKey(host: KeyHost): string {
  try {
    return keptKey(openKeyDir(host), KEY_NAME);
  } catch (error) {
    if (!warnedAboutKey) {
      warnedAboutKey = true;
      host.settings.log(
        "warn",
        `Couldn't keep the key that signs compiled programs (${reasonOf(error)}). ` +
          "Programs compiled now can't be run by a later process. Set AGENCY_CHECKPOINT_KEY to change that.",
      );
    }
    return processKey;
  }
}

/** The kept key, in a list, or an empty list when there is none to read. */
function keptKeys(host: KeyHost): string[] {
  try {
    const key = readKeptKey(openKeyDir(host), KEY_NAME);
    return key === null ? [] : [key];
  } catch (error) {
    host.settings.log("debug", `No kept key for compiled programs: ${reasonOf(error)}`);
    return [];
  }
}

/** The key folder, made private to this user when missing. Throws when it
 *  cannot be made, or when someone else can use it. */
function openKeyDir(host: KeyHost): string {
  mkdir(root(agencyHomeDir(host)), "");
  const dir = signingKeyDir(host);
  makePrivateDir(dir);
  return dir;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
