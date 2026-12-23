import { checkPolicy, checkPolicyExplicit, validatePolicy } from "@/runtime/policy.js";
import { currentRun } from "@/runtime/asyncContext.js";
import { noteCliPolicyHandler } from "@/runtime/underPolicy.js";
import { currentHost } from "@/runtime/currentHost.js";
import { processSlot } from "@/runtime/processSlot.js";
import { isAnsweringSubprocess } from "@/runtime/answeringSubprocess.js";
import path from "#path";
import { assertContained } from "./assertContained.js";
import { allAlwaysScopes, type ScopedField } from "@/runtime/alwaysScope.js";
import { builtinEffectSets } from "@/runtime/effectSets.js";
import {
  folderChoices,
  inSharedApprovalSet,
  sharedApprovalSet,
  SHARED_APPROVAL_SETS,
  type FolderChoice,
} from "@/runtime/alwaysChoices.js";
import { effectRisk, RISK_COLOR, type EffectRisk } from "@/runtime/effectRisk.js";
export {
  validatePolicy as _validatePolicy,
  escapeGlob as _escapeGlob,
  rulesFor as _rulesFor,
} from "@/runtime/policy.js";

/** `checkPolicy` from Agency: the `dir` patterns stand for the directories
 *  the run resolved when its context was built. */
export function _checkPolicy(
  policy: Policy,
  interrupt: PolicyInterrupt,
): ReturnType<typeof checkPolicy> {
  const { ctx } = currentRun();
  return checkPolicy(policy, interrupt, ctx.policyDirs);
}

/** The line a prompt prints for an interrupt another agent raised, or ""
 *  for the program's own. */
export function _interruptSourceLine(intr: Intr): string {
  return intr.from ? describeInterruptSource(intr.from) : "";
}
/** The policy the run's root handler answers with, or `{}` when it has
 *  none. A copy: the live policy belongs to the handler, and a caller that
 *  changed it would change what the handler approves. */
export function _runPolicy(): Policy {
  const { ctx } = currentRun();
  return structuredClone(ctx.runPolicy ?? {});
}
export {
  alwaysScopeFor as _alwaysScopeFor,
  allAlwaysScopes as _allAlwaysScopes,
} from "@/runtime/alwaysScope.js";
export { describeScope as _describeScope } from "@/runtime/alwaysChoices.js";
import type { MatchPattern, Policy, PolicyInterrupt } from "@/runtime/policy.js";
import { describeInterruptSource } from "@/runtime/interruptSource.js";
import {
  buildScopedMatch,
  decisionForOfferedKey,
  folderField,
  itemChoices,
  picksWithoutAsking,
  policyAfterDecision,
  promptOptions,
  sharedSetFor,
  unrejectedEffects,
  type KnownPicks,
  type PromptContext,
  type PromptOption,
  type PromptScope,
  type RulePicks,
  type SharedSet,
} from "@/runtime/interruptPromptOptions.js";
import { PROMPT_OPTION_ROWS, type PromptDecision } from "@/runtime/interruptPromptTable.js";
export { decisionApproves as _decisionApproves } from "@/runtime/interruptPromptTable.js";
import type { Intr } from "@/runtime/interruptPrompts.js";
export {
  recordRule as _recordRule,
  stripControlChars as _stripControlChars,
} from "@/runtime/interruptPromptOptions.js";

// std::policy's side of lib/runtime/interruptPromptOptions.ts. Each
// function below is that file's function of the same name, with the
// context taken from the current run and `fields` as the caller's
// per-effect scope overrides (`cliPolicyHandler`'s `fields:`).

function runPromptContext(fields: Record<string, ScopedField[]>): PromptContext {
  const { ctx } = currentRun();
  return {
    overrides: fields,
    registered: allAlwaysScopes(),
    sets: builtinEffectSets(),
    dirs: ctx.policyDirs,
  };
}

export function _buildScopedMatch(
  intr: Intr,
  fields: Record<string, ScopedField[]>,
): Record<string, MatchPattern> {
  return buildScopedMatch(intr, runPromptContext(fields));
}

export function _folderField(intr: Intr, fields: Record<string, ScopedField[]>): string {
  return folderField(intr, runPromptContext(fields));
}

export function _sharedSetFor(intr: Intr, fields: Record<string, ScopedField[]>): SharedSet {
  return sharedSetFor(intr, runPromptContext(fields));
}

export function _unrejectedEffects(policy: Policy, intr: Intr, effects: string[]): string[] {
  const { ctx } = currentRun();
  return unrejectedEffects({ policy, intr, effects, dirs: ctx.policyDirs });
}

/** A row of the terminal menu, the shape of `ChoiceItem` in std::ui/cli. */
type MenuItem = {
  key: string;
  label: string;
  tone: "approve" | "reject";
  detail?: string;
  followUp?: boolean;
};

// The menu draws `tone` as the key's color and `followUp` as a "›" that
// says another question is coming. A row whose rule has a scope always
// carries `followUp`, true or false.
function menuItem(option: PromptOption): MenuItem {
  const { key, label, response, detail, steps } = option;
  const row = PROMPT_OPTION_ROWS.find((one) => one.key === key);
  const hasScope = row?.covers === "scope" || row?.covers === "set";
  return {
    key,
    label,
    tone: response,
    ...(detail === undefined ? {} : { detail }),
    ...(hasScope ? { followUp: steps.length > 0 } : {}),
  };
}

/** The options to show for `intr`, as rows of the terminal menu. */
export function _promptMenuItems(intr: Intr, fields: Record<string, ScopedField[]>): MenuItem[] {
  return promptOptions(intr, runPromptContext(fields)).map(menuItem);
}

/** The decision `key` stands for, or "" when it is not one of
 *  `offeredKeys`. */
export function _offeredDecision(key: string, offeredKeys: string[]): PromptDecision | "" {
  return decisionForOfferedKey(key, offeredKeys) ?? "";
}

/** The widths to use with no question asked. A part is null when the
 *  person must pick it. */
export function _picksWithoutAsking(
  intr: Intr,
  decision: PromptDecision,
  fields: Record<string, ScopedField[]>,
): KnownPicks {
  return picksWithoutAsking(intr, decision, runPromptContext(fields));
}

/** How much of a list a rule may pin, as the choices of the terminal's
 *  command step. `note` is "" when a choice has none. */
export function _itemChoices(
  intr: Intr,
  fields: Record<string, ScopedField[]>,
): Required<PromptScope>[] {
  return itemChoices(intr, runPromptContext(fields)).map((choice) => ({
    ...choice,
    note: choice.note ?? "",
  }));
}

/** The policy after `decision`, and whether it differs from `policy`, so
 *  the caller knows whether there is anything to save. */
export function _policyAfterDecision(
  policy: Policy,
  intr: Intr,
  decision: PromptDecision,
  picks: RulePicks,
  fields: Record<string, ScopedField[]>,
): { policy: Policy; changed: boolean } {
  const next = policyAfterDecision({
    policy,
    intr,
    decision,
    picks,
    context: runPromptContext(fields),
  });
  return { policy: next, changed: JSON.stringify(next) !== JSON.stringify(policy) };
}

/** The folders the prompt's folder step offers for `value`, measured
 *  against the directories the run resolved when its context was built. */
export function _folderChoices(value: string): FolderChoice[] {
  const { ctx } = currentRun();
  return folderChoices(value, ctx.policyDirs);
}

/** The listed effect set one answer may cover for `effect`, with each
 *  member's scope resolved through the caller's `fields:` overrides, and
 *  the words the prompt uses for it ("all reads"). Empty when no set
 *  applies. */
export function _sharedApprovalSet(
  effect: string,
  overrides: Record<string, ScopedField[]>,
): { name: string; phrase: string; members: string[] } {
  const set = sharedApprovalSet(effect, allAlwaysScopes(), overrides, builtinEffectSets());
  if (set === null) {
    return { name: "", phrase: "", members: [] };
  }
  return { name: set.name, phrase: SHARED_APPROVAL_SETS[set.name], members: set.members };
}

/** How much the prompt for `effect` should catch the eye. */
export function _effectRisk(effect: string): EffectRisk {
  return effectRisk(effect, builtinEffectSets());
}

/** `text` in the bold color for `risk`. The prompt colors the effect name
 *  with it. */
export function _riskColored(risk: EffectRisk, text: string): string {
  return RISK_COLOR[risk](text);
}

/** Whether `effect` belongs to a set that gets the broader answers. */
export function _inSharedApprovalSet(effect: string): boolean {
  return inSharedApprovalSet(effect, builtinEffectSets());
}

// Built-in policies live in the runtime (single source of truth, shared with
// the `agency run --policy` CLI resolver and the runtime handler); re-export
// them so `std::policy` can surface the same set to Agency code (the agent).
// The --approve / --reject overlay, shared with `agency run` (resolveRunPolicy).
export { policyOverlayFromFlags as _policyOverlayFromFlags } from "@/runtime/policyFlags.js";
export {
  missingPolicyRules as _missingPolicyRules,
  appendPolicyRules as _appendPolicyRules,
  insertApproveRule as _insertApproveRule,
} from "@/runtime/policyUpdate.js";

export {
  builtinPolicy as _builtinPolicy,
  portableBuiltinPolicy as _portableBuiltinPolicy,
  builtinPolicyNames as _builtinPolicyNames,
  BUILTIN_POLICIES as _BUILTIN_POLICIES,
  minimalAutoApprovePolicy as _minimalAutoApprovePolicy,
  recommendedAutoApprovePolicy as _recommendedAutoApprovePolicy,
  withWritesPolicy as _withWritesPolicy,
  approveAllPolicy as _approveAllPolicy,
  AGENCY_SAFE_SUBCOMMANDS as _AGENCY_SAFE_SUBCOMMANDS,
} from "@/runtime/builtinPolicies.js";

/** A policy save, worked out before its `std::write` interrupt: the real
 *  directory and file name the interrupt names, and the exact text that
 *  will be written, so the approver sees what the file will say. */
export type PolicyWrite = { dir: string; filename: string; content: string };

/** Validate a policy and resolve where it goes. Nothing is written. */
export async function _preparePolicyWrite(
  filePath: string,
  policy: Policy,
  allowedPaths?: string[],
): Promise<PolicyWrite> {
  const host = currentHost();
  const result = validatePolicy(policy);
  if (!result.success) throw new Error(`Invalid policy: ${result.error}`);
  await assertContained(host, filePath, allowedPaths ?? []);
  const real = await host.files.realPath(filePath);
  return {
    dir: path.dirname(real),
    filename: path.basename(real),
    content: JSON.stringify(policy, null, 2) + "\n",
  };
}

/** The real directory of a policy file, spelled the way a `std::read` or
 *  `std::write` payload spells it. The CLI handler compares it with the
 *  payload to recognize interrupts for its own file. */
export async function _policyFileDir(filePath: string): Promise<string> {
  const host = currentHost();
  return path.dirname(await host.files.realPath(filePath));
}

/** Write a prepared policy to the directory its approval named. The file
 *  is created readable by its owner only. */
export async function _writePreparedPolicy(write: PolicyWrite): Promise<void> {
  const host = currentHost();
  await host.files.writeText(await host.files.fixedRoot(write.dir), write.filename, write.content, {
    fileMode: 0o600,
  });
}

/** Validate and write a policy with no interrupt. Only the bundled agents
 *  call this, for a save their user asked for in the agent's own setup.
 *  Agency code goes through `writePolicyFile` in std::policy, which raises
 *  `std::write` first. */
export async function _writePolicyFile(filePath: string, policy: Policy, allowedPaths?: string[]) {
  await _writePreparedPolicy(await _preparePolicyWrite(filePath, policy, allowedPaths));
}

// What `cliPolicyHandler` keeps outside the execution model, so a
// checkpoint restore leaves it alone. The handler's own state is Agency
// globals, which a restore replaces with the ones in the checkpoint.
type ProcessPolicyState = {
  /** A policy the handler takes at its next interrupt, once. */
  afterRestore: { file: string; policy: Policy; answersOnly: boolean } | null;
  /** Whether an interrupt no rule decides is left unanswered. */
  defersUndecided: boolean;
};

const processPolicy = processSlot<ProcessPolicyState>("agency.cliPolicy", () => ({
  afterRestore: null,
  defersUndecided: false,
}));

/** Called when this run builds a `cliPolicyHandler`. */
export function _noteCliPolicyHandler(): void {
  noteCliPolicyHandler(currentRun());
}

/** Whether a rule of `policy` sends the interrupt to a person, which
 *  `_checkPolicy` answers the same way as no rule at all. */
export function _asksByRule(policy: Policy, interrupt: PolicyInterrupt): boolean {
  const { ctx } = currentRun();
  return checkPolicyExplicit(policy, interrupt, ctx.policyDirs)?.type === "propagate";
}

export function _setPolicyAfterRestore(file: string, policy: Policy, answersOnly: boolean): void {
  processPolicy.set({ ...processPolicy.get(), afterRestore: { file, policy, answersOnly } });
}

/** The policy set with `_setPolicyAfterRestore`, or null. It is given once. */
export function _takePolicyAfterRestore(): ProcessPolicyState["afterRestore"] {
  const state = processPolicy.get();
  processPolicy.set({ ...state, afterRestore: null });
  return state.afterRestore;
}

export function _setDefersUndecided(defers: boolean): void {
  processPolicy.set({ ...processPolicy.get(), defersUndecided: defers });
}

/** Whether the handler leaves this interrupt unanswered. Never for one a
 *  subprocess raised: the program's restore of the checkpoint could not
 *  answer the child (`answeringSubprocess.ts`), so the person is asked. */
export function _defersUndecided(): boolean {
  return processPolicy.get().defersUndecided && !isAnsweringSubprocess();
}
