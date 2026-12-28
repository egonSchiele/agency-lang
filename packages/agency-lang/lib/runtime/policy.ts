import path from "#path";
import picomatch from "picomatch";
import { z } from "zod";
import { bashGlobMayName } from "./bashGlob.js";
import { isContained } from "../stdlib/isContained.js";
import type { InterruptSource } from "./interrupts.js";

/** The longest pattern picomatch accepts. It throws on a longer one, and a
 *  rule that throws would break every interrupt that reaches it. */
export const MAX_PATTERN_LENGTH = 65536;

/** As the last item of a list pattern, "any items after this, or none". */
export const REST_OF_LIST = "**";

/** A glob for one value, or a list of globs matched against a list by
 *  position. See "Rule matching" in docs/dev/agents/approval-policies.md. */
export type MatchPattern = string | string[];

const PatternSchema = z
  .string()
  .max(MAX_PATTERN_LENGTH, `a pattern must be at most ${MAX_PATTERN_LENGTH} characters`);

export const PolicyRuleSchema = z
  .object({
    match: z.record(z.string(), z.union([PatternSchema, z.array(PatternSchema)])).optional(),
    action: z.enum(["approve", "reject", "propagate"]),
    /** Message the rejection carries back to whoever raised the interrupt —
     *  for a rejected tool call, what the model reads (e.g. "Use safeBash
     *  instead of bash"). Only valid on a reject rule. */
    rejectMessage: z.string().min(1, "rejectMessage must not be empty").optional(),
  })
  .refine((rule) => rule.rejectMessage === undefined || rule.action === "reject", {
    message: 'rejectMessage is only valid on a rule whose action is "reject"',
  });

export type PolicyRule = z.infer<typeof PolicyRuleSchema>;

export const PolicySchema = z.record(z.string(), z.array(PolicyRuleSchema));

export type Policy = z.infer<typeof PolicySchema>;

type PolicyResult =
  | { type: "approve" }
  | { type: "reject"; message?: string; value?: string }
  | { type: "propagate" };

/** The result for one matched rule. A reject rule's `rejectMessage` rides
 *  along as `message` — the documented field — and again as `value`,
 *  because a handler may return this result directly as its response
 *  (`return checkPolicy(policy, intr)` is a supported idiom) and the
 *  handler chain reads a rejection's reason from `value`. */
function ruleResult(rule: PolicyRule): PolicyResult {
  if (rule.action === "reject" && rule.rejectMessage !== undefined) {
    return { type: "reject", message: rule.rejectMessage, value: rule.rejectMessage };
  }
  return { type: rule.action };
}

/** Escape picomatch metacharacters so a literal value matches only itself
 *  inside a pattern. Used for every value a generated rule pins, and for
 *  the base directory of the built-in scoped policies. */
export function escapeGlob(s: string): string {
  return s.replace(/[\\*?{}()[\]!@+|,^$"]/g, "\\$&");
}

/** `escapeGlob`, for text that goes inside braces. picomatch reads `..`
 *  there as a range, so `{v1..v2,v1..v2/**}` would match `/` and `q` and
 *  not the folder. It reads a range even when the dots have backslashes,
 *  so each dot goes in brackets. */
function escapeInBraces(text: string): string {
  return escapeGlob(text).replaceAll("..", "[.][.]");
}

/** The pattern for a folder and everything below it: `{/proj,/proj/**}`. */
export function folderAndBelow(folder: string): string {
  const literal = escapeInBraces(folder);
  return `{${literal},${literal}/**}`;
}

/** `folder` as literal text for the place in a pattern that follows
 *  `before`. Its dots change only inside braces: `fileLimits.ts` also
 *  compares a pattern with bash's rules, where `[.]` is not a plain dot. */
function folderAfter(before: string, folder: string): string {
  const syntax = before.replace(/\\./g, "");
  const inBraces = syntax.split("{").length > syntax.split("}").length;
  return inBraces ? escapeInBraces(folder) : escapeGlob(folder);
}

/** `pattern` with each `placeholder` replaced by `folder` as literal text. */
function substituteFolder(pattern: string, placeholder: string, folder: string): string {
  return pattern.replaceAll(placeholder, (_match, offset: number) =>
    folderAfter(pattern.slice(0, offset), folder),
  );
}

/** The keys of a rule's `match` that say which other agent the rule is
 *  for. They are read from the interrupt's `from`, which this program's
 *  runtime sets, and never from its data, which the other agent wrote. A
 *  rule with none of them is for the program's own code. There is no key
 *  for the agent's name: the name is what the agent said. See "Rules for
 *  other agents" in docs/dev/agents/approval-policies.md. */
export const FROM_KEYS = ["from.address", "from.group", "from.connection"] as const;

type FromKey = (typeof FROM_KEYS)[number];

/** Every key that starts with this is read from `from`, so a key that is
 *  not one of `FROM_KEYS`, such as `from.name`, matches nothing. */
const FROM_PREFIX = "from.";

function isFromKey(key: string): key is FromKey {
  return (FROM_KEYS as readonly string[]).includes(key);
}

/** Whether a rule says which other agent it is for. */
export function isForOtherAgents(rule: PolicyRule): boolean {
  return Object.keys(rule.match ?? {}).some(isFromKey);
}

/** The rules a policy holds for one effect. Own keys only: an effect name
 *  comes from a program or a flag, and a name such as "constructor" would
 *  otherwise read a function every object inherits. */
export function rulesFor(policy: Policy, effect: string): PolicyRule[] {
  return Object.hasOwn(policy, effect) ? (policy[effect] ?? []) : [];
}

export function checkPolicy(
  policy: Policy,
  interrupt: PolicyInterrupt,
  dirs: PolicyDirs,
): PolicyResult {
  return checkPolicyExplicit(policy, interrupt, dirs) ?? { type: "propagate" };
}

/** Like `checkPolicy`, but returns null when NO rule matched — callers that
 * need to distinguish an explicit `propagate` rule from plain fall-through
 * (e.g. the run-policy chain handler, which must stay silent on effects the
 * policy never mentions) use this; everyone else keeps `checkPolicy`'s
 * fall-through-is-propagate contract. */
export function checkPolicyExplicit(
  policy: Policy,
  interrupt: PolicyInterrupt,
  dirs: PolicyDirs,
): PolicyResult | null {
  // Effect-specific rules take precedence over the wildcard.
  for (const rule of rulesFor(policy, interrupt.effect)) {
    if (matchesRule(rule, interrupt, dirs)) {
      return ruleResult(rule);
    }
  }

  // Wildcard catch-all: the `"*"` effect key applies to any interrupt whose
  // own effect had no matching rule. This is how an "approve-all" policy
  // covers effects it doesn't enumerate (a plain per-effect map would
  // `propagate` — i.e. surface to the user — on anything unlisted).
  for (const rule of rulesFor(policy, "*")) {
    if (matchesRule(rule, interrupt, dirs)) {
      return ruleResult(rule);
    }
  }

  return null;
}

// picomatch fails to match patterns starting with `./` when combined
// with `**` or brace expansions (e.g. `./docs/guide{,/**}` vs
// `./docs/guide` returns false). Strip a leading `./` from both
// pattern and value so paths normalize before matching.
function stripDotSlash(s: string): string {
  return s.startsWith("./") ? s.slice(2) : s;
}

// The launch path is data, not pattern: without escaping, a directory
// whose name contains glob characters (say `v*1`) would widen the rule to
// its siblings — a safety boundary, so the substituted prefix must match
// itself only. Glob syntax stays live only in the user-written suffix.
/** The directories a `dir` pattern can stand for, resolved once when the
 *  run's context is built (lib/runtime/policyDirs.ts). The matcher takes
 *  them as plain strings and touches no file: it runs while an interrupt is
 *  being answered, and a disk read does not belong on that path. */
export type PolicyDirs = {
  /** Where the agent was launched; what `.` means in a `dir` pattern. */
  cwd: string;
  /** What `<agent-home>` means. */
  agentHome: string;
  /** What `<home>` means: the user's home directory. */
  home: string;
  /** What `<agency>` means, or null when the install root cannot be found
   *  (a bundled build with no package.json above it). The placeholder then
   *  stays as written, so the rule never matches; nothing throws. */
  agencyInstallDir: string | null;
};

// In a path field (`DOT_FIELDS`), `.` also means "wherever the agent was
// launched".
// Tools absolutize the dir they put in interrupt data, so a literal `.` in
// a policy file could never match those; resolving it lets a static policy
// say "the current directory, whatever it is" instead of hard-coding an
// absolute path. The replacement covers `.` standing alone, at the start of
// a path (`./sub/**`), and as a brace alternative (`{.,./**}`). `**` then
// reaches dot folders under the launch directory, unless the launch
// directory is too wide (see `tooBroad`).
// The launch path is data, not pattern: without escaping, a directory
// whose name contains glob characters (say `v*1`) would widen the rule to
// its siblings — a safety boundary, so the substituted prefix must match
// itself only. Glob syntax stays live only in the user-written suffix.
// `resolvedCwd` is the real path of the launch directory, so a symlinked one
// (a linked checkout, macOS /tmp) shares one path identity with interrupt
// payloads, which the contained-filename wrappers canonicalize the same way.
export function substituteDot(pattern: string, resolvedCwd: string): string {
  // Callback, not a replacement string: a legal cwd containing `$&`/`$'`
  // would otherwise be interpreted as replacement-string syntax.
  return pattern.replace(
    /(^|\{|,)\.(?=$|\/|,|\})/g,
    (_match, prefix: string, offset: number) =>
      prefix + folderAfter(pattern.slice(0, offset) + prefix, resolvedCwd),
  );
}

/** In a `dir` pattern, `<agency>` stands for the directory the agency
 *  package is installed in. A rule approving reads of the shipped docs and
 *  skills can then be saved to a policy file without pinning the install
 *  path of one machine or one version. */
export const AGENCY_INSTALL_DIR_PLACEHOLDER = "<agency>";

/** Replace `<agency>` with the resolved install directory, escaped so a
 *  path containing glob or brace characters stays literal. */
export function substituteInstallDir(pattern: string, installDir: string | null): string {
  if (installDir === null) {
    return pattern;
  }
  return substituteFolder(pattern, AGENCY_INSTALL_DIR_PLACEHOLDER, installDir);
}

/** In a `dir` pattern, `<agent-home>` stands for the agent home directory
 *  (`AGENCY_AGENT_HOME`, or `~/.agency-agent`). The built-in read scope
 *  uses it for the home and everything under it, and the write scope for
 *  the agent's own settings file, so a saved policy keeps meaning
 *  "wherever the agent home is now". */
export const AGENT_HOME_PLACEHOLDER = "<agent-home>";

/** Replace `<agent-home>` with the resolved home, escaped the same way. */
export function substituteAgentHome(pattern: string, agentHome: string): string {
  return substituteFolder(pattern, AGENT_HOME_PLACEHOLDER, agentHome);
}

/** In a `dir` pattern, `<home>` stands for the user's home directory. The
 *  built-in read scope uses it for `~/.claude/skills` only. */
export const HOME_PLACEHOLDER = "<home>";

/** Replace `<home>` with the resolved home, escaped the same way. */
export function substituteHome(pattern: string, home: string): string {
  return substituteFolder(pattern, HOME_PLACEHOLDER, home);
}

/** Every directory placeholder in `pattern` replaced by what it means for
 *  this run. `.` is handled apart, by `substituteDot`. */
export function substitutePlaceholders(pattern: string, dirs: PolicyDirs): string {
  const withInstall = substituteInstallDir(pattern, dirs.agencyInstallDir);
  const withAgentHome = substituteAgentHome(withInstall, dirs.agentHome);
  return substituteHome(withAgentHome, dirs.home);
}

/** The data fields that hold a path, where the named placeholders
 *  (`<agent-home>`, `<home>`, `<agency>`) are resolved: `dir` for the
 *  single-file effects, `target` for a remove, `src` and `dest` for a copy
 *  or a move. */
const PLACEHOLDER_FIELDS = ["dir", "target", "src", "dest"];

/** The data fields where `.` means the run's folder: the path fields
 *  above, and `cwd` for git. `with-writes` scopes all five, so a copy of
 *  it built on `.` follows the run to any folder. */
const DOT_FIELDS = [...PLACEHOLDER_FIELDS, "cwd"];

/** True for a folder a grant must never cover: the home directory or the
 *  agent home, a folder holding either, or a filesystem root. A root is
 *  checked apart from the home directory because on Windows another
 *  drive's root (`D:\`) does not hold the home directory. The folder step
 *  never offers such a folder, and a `.` rule in a run launched in one does
 *  not reach dot folders, so `{.,./**}` in `~` never covers `~/.ssh`. */
export function tooBroad(folder: string, dirs: { home: string; agentHome: string }): boolean {
  return (
    isContained(dirs.home, folder) ||
    isContained(dirs.agentHome, folder) ||
    path.dirname(folder) === folder
  );
}

/** A glob match. `**` reaches dot folders (`dot`) except where the caller
 *  says otherwise: a `.` rule in a run launched in a folder that is too
 *  wide. */
function matchesGlob(value: string, pattern: string, dot = true): boolean {
  if (pattern === "") {
    return value === "";
  }
  if (!pattern.includes(ESCAPED_BACKSLASH)) {
    return picomatch.isMatch(value, pattern, { dot });
  }
  // As picomatch has it: a value written the same as the pattern matches.
  if (value === pattern) {
    return true;
  }
  const [standIn, other] = twoCharactersNotIn(pattern);
  const plainPattern = pattern.replace(/\\([^])/g, (pair) =>
    pair === ESCAPED_BACKSLASH ? standIn : pair,
  );
  // The value may hold the stand-in already. The pattern names neither
  // character, so to the pattern they are the same, and one can take the
  // other's place.
  const plainValue = value.replaceAll(standIn, other).replaceAll("\\", standIn);
  return picomatch.isMatch(plainValue, plainPattern, { dot });
}

/** A pattern's way to say one backslash. picomatch 4.0.4 misreads two or
 *  more in a row: it matches the wrong values, and for some patterns, such
 *  as the one that pins `(a)` and two backslashes, it never returns. So it
 *  is given another character in place of a backslash, in the pattern and
 *  the value alike. */
const ESCAPED_BACKSLASH = "\\\\";

/** The first and last of Unicode's private-use characters that are one
 *  UTF-16 unit long. None has a meaning in a glob, and none is half of a
 *  longer character. */
const FIRST_PRIVATE_USE = 0xe000;
const LAST_PRIVATE_USE = 0xf8ff;

/** Thrown for a pattern that holds an escaped backslash and nearly every
 *  private-use character, so nothing is left to stand in for the
 *  backslash. `matchesRule` decides what that means for the rule. */
class NoStandInError extends Error {}

/** Two private-use characters that `pattern` does not hold. Only the
 *  pattern is searched, once: the value may come from another agent, and
 *  must not decide how long this takes or whether it succeeds. */
function twoCharactersNotIn(pattern: string): [string, string] {
  const held: boolean[] = [];
  for (let index = 0; index < pattern.length; index += 1) {
    held[pattern.charCodeAt(index)] = true;
  }
  const free: string[] = [];
  for (let code = FIRST_PRIVATE_USE; code <= LAST_PRIVATE_USE && free.length < 2; code += 1) {
    if (held[code] !== true) {
      free.push(String.fromCharCode(code));
    }
  }
  if (free.length < 2) {
    throw new NoStandInError("a pattern holds too many private-use characters to be compared");
  }
  return [free[0], free[1]];
}

/** The interrupt fields a policy reads. `from` is set on an interrupt that
 *  reached this program from another agent, and absent on its own. */
export type PolicyInterrupt = {
  effect: string;
  message: string;
  data: any;
  origin: string;
  from?: InterruptSource | null;
};

/** A rule is for the program's own code or for other agents, never both:
 *  one with no `from.` key does not match an interrupt that has `from`,
 *  under `"*"` too, and one with a `from.` key does not match an interrupt
 *  that has none. So no rule written before these keys, an approve-all
 *  policy included, approves what another agent does. */
function matchesRule(rule: PolicyRule, interrupt: PolicyInterrupt, dirs: PolicyDirs): boolean {
  const from = interrupt.from ?? null;
  if (isForOtherAgents(rule) !== (from !== null)) return false;
  if (!rule.match) return true; // catch-all
  const seesGlobs = rule.action !== "approve";
  return Object.entries(rule.match).every(([key, pattern]) =>
    orWhenNotComparable(seesGlobs, () =>
      key.startsWith(FROM_PREFIX)
        ? matchesSource(key, pattern, from)
        : matchesField(key, pattern, fieldValue(key, interrupt), seesGlobs, dirs),
    ),
  );
}

/** What `compare` says, or `otherwise` for a pattern that cannot be
 *  compared. Such a pattern counts as no match in an approve rule and as a
 *  match in a reject or propagate rule, so the rule never lets more
 *  through than it says. */
function orWhenNotComparable(otherwise: boolean, compare: () => boolean): boolean {
  try {
    return compare();
  } catch (error) {
    if (error instanceof NoStandInError) {
      return otherwise;
    }
    throw error;
  }
}

function fieldValue(key: string, interrupt: PolicyInterrupt): unknown {
  if (key === "origin") return interrupt.origin;
  if (key === "message") return interrupt.message;
  return interrupt.data?.[key];
}

/** Whether one `from.` key of a rule matches where the interrupt came
 *  from. The pattern is one glob, matched as written. An address or a
 *  connection that is null (the interrupt was relayed by a child process)
 *  matches nothing. A group matches when any one of the connection's
 *  groups does, where a list in the data needs every item to match: a
 *  rule names one label, and a connection may carry several. */
function matchesSource(key: string, pattern: MatchPattern, from: InterruptSource | null): boolean {
  if (from === null || typeof pattern !== "string") return false;
  if (key === "from.address") return matchesNullable(from.address, pattern);
  if (key === "from.connection") return matchesNullable(from.connection, pattern);
  if (key === "from.group") return groupsOf(from).some((group) => matchesGlob(group, pattern));
  return false;
}

function matchesNullable(value: unknown, pattern: string): boolean {
  return typeof value === "string" && matchesGlob(value, pattern);
}

function groupsOf(from: InterruptSource): string[] {
  const groups: unknown = from.groups;
  return Array.isArray(groups) ? groups.filter((group) => typeof group === "string") : [];
}

/** Whether one field of an interrupt matches one pattern of a rule. Which
 *  comparison applies depends on the shapes of the two, and for a scalar
 *  value on whether the rule approves: the table is in "Rule matching" in
 *  docs/dev/agents/approval-policies.md. */
function matchesField(
  key: string,
  pattern: MatchPattern,
  value: unknown,
  seesGlobs: boolean,
  dirs: PolicyDirs,
): boolean {
  // A null field is one the call did not fill in, such as `file` on a
  // directory search, so a rule that names it does not match.
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return matchesList(pattern, value);
  if (typeof pattern !== "string" || !isScalar(value)) return false;
  const text = String(value);
  if (matchesScalar(key, pattern, text, dirs)) {
    return true;
  }
  // A reject or propagate rule also matches a value that can name the
  // rule's file: `cat config/*.json` asks with the filename `*.json`, and
  // a reject rule for `secrets.json` must see it.
  return seesGlobs && bashGlobMayName(stripDotSlash(text), stripDotSlash(pattern));
}

export function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

/** Whether a pattern names `.`: standing alone, as a `./` prefix, or as a
 *  brace alternative, as `substituteDot` reads it. */
function namesDot(pattern: string): boolean {
  return /(^|\{|,)\.(?=$|\/|,|\})/.test(pattern);
}

/** Whether a pattern may stand for a folder on this machine: it names `.`
 *  or holds a placeholder. A value another agent sent that reads this way
 *  must not be pinned. A rule for its folder `.` would also match every
 *  absolute path, because picomatch reads `./**` as `**`. */
export function namesLocalFolder(pattern: string): boolean {
  const placeholders = [AGENCY_INSTALL_DIR_PLACEHOLDER, AGENT_HOME_PLACEHOLDER, HOME_PLACEHOLDER];
  return namesDot(pattern) || placeholders.some((each) => pattern.includes(each));
}

function matchesScalar(key: string, pattern: string, value: string, dirs: PolicyDirs): boolean {
  // The raw pattern first (relative values match relative patterns as
  // before), then the cwd-resolved form for dir patterns, so `.` gains its
  // meaning without taking any match away. A `.` rule in a run launched in
  // the home folder (or a folder holding it or the agent home) does not
  // reach dot folders: there `{.,./**}` would cover `~/.ssh`.
  // An absolute value against a path pattern that names `.` is left to the
  // `.` branch: read raw, `./**` loses its `./` and becomes `**`, which
  // matches every absolute path, `~/.ssh` included, from any run folder.
  const dotOnly = DOT_FIELDS.includes(key) && path.isAbsolute(value) && namesDot(pattern);
  const raw = !dotOnly && matchesGlob(stripDotSlash(value), stripDotSlash(pattern));
  // The placeholders are spelled here too, so a pattern that mixes them
  // with `.` (`{./secrets/**,<home>/.ssh/**}`) keeps its other alternatives.
  const dotPattern = PLACEHOLDER_FIELDS.includes(key)
    ? substitutePlaceholders(pattern, dirs)
    : pattern;
  const viaDot =
    !raw &&
    DOT_FIELDS.includes(key) &&
    matchesGlob(
      stripDotSlash(value),
      stripDotSlash(substituteDot(dotPattern, dirs.cwd)),
      !tooBroad(dirs.cwd, dirs),
    );
  // The placeholder branch would read `./**` raw too (picomatch drops a
  // leading `./`), so a pattern that names `.` is the `.` branch's alone.
  const viaPlaceholders =
    !raw &&
    !viaDot &&
    !dotOnly &&
    PLACEHOLDER_FIELDS.includes(key) &&
    matchesGlob(stripDotSlash(value), substitutePlaceholders(pattern, dirs));
  return raw || viaDot || viaPlaceholders;
}

/** A string pattern matches a list when the list is not empty and every
 *  item matches. An empty list must not pass: `git add --all` raises with
 *  no paths, and a rule for `src/**` must not approve it. A list pattern
 *  matches item by item, and a last `**` stands for any items after it. */
function matchesList(pattern: MatchPattern, items: unknown[]): boolean {
  if (!items.every(isScalar)) return false;
  const texts = items.map(String);
  if (typeof pattern === "string") {
    return texts.length > 0 && texts.every((item) => matchesItem(item, pattern));
  }
  const hasRest = pattern[pattern.length - 1] === REST_OF_LIST;
  const fixed = hasRest ? pattern.slice(0, -1) : pattern;
  const fits = hasRest ? texts.length >= fixed.length : texts.length === fixed.length;
  return fits && fixed.every((one, index) => matchesItem(texts[index], one));
}

/** One list item against one glob, compared as written. picomatch drops a
 *  leading `./` from a pattern, which would make the argument `x` match a
 *  rule saved for `./x`, so the prefix is compared here, before the glob. */
function matchesItem(item: string, pattern: string): boolean {
  const patternHasPrefix = pattern.startsWith("./");
  if (patternHasPrefix !== item.startsWith("./")) return false;
  return patternHasPrefix
    ? matchesGlob(item.slice(2), pattern.slice(2))
    : matchesGlob(item, pattern);
}

export function validatePolicy(policy: any): { success: boolean; error?: string } {
  const result = PolicySchema.safeParse(policy);
  if (!result.success) {
    return { success: false, error: result.error.message };
  }
  return { success: true };
}
