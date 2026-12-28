// Terminal prompt mechanics for deciding a surfaced interrupt, in a leaf that
// imports only the response API (interruptResponse.ts), the table of
// prompt options (interruptPromptTable.ts, which imports nothing) and the
// words for where an interrupt came from (interruptSource.ts), never the
// runtime interrupt machinery. This keeps the runtime dependency graph
// one-way: interruptResponse ◀ interruptPrompts ◀ interruptResolution, with
// runPolicyHandler also depending on this leaf. runPolicyHandler re-exports
// these names so existing imports keep resolving.

import { defaultHost } from "#default-host";
import { color } from "@/utils/termcolors.js";
import { stripControlCharacters } from "@/utils/controlCharacters.js";
import type { ScopedField } from "./alwaysScope.js";
import { EFFECT_WIDE_ROWS } from "./interruptPromptTable.js";
import type { PromptDecision, PromptOptionRow } from "./interruptPromptTable.js";
import { approve, reject } from "./interruptResponse.js";
import type { InterruptResponse } from "./interruptResponse.js";
import type { InterruptSource } from "./interrupts.js";
import { describeInterruptSource, rememberedAnswerKey } from "./interruptSource.js";

export type { PromptDecision } from "./interruptPromptTable.js";

/** The interrupt fields a prompt reads. A full runtime `Interrupt` satisfies it. */
export type Intr = {
  effect: string;
  message: string;
  data: any;
  origin: string;
  expectsValue?: boolean;
  /** The "always" fields the program that raised it declares. Read only
   *  when `from` is set. */
  alwaysScope?: ScopedField[];
  /** Where it came from, when another agent raised it. */
  from?: InterruptSource | null;
};

export type PromptFn = (intr: Intr) => Promise<PromptDecision>;

// Prompt for a value-expecting interrupt (`const x = raise …`): returns the
// full response (approve carries the typed answer) rather than a decision.
export type ValuePromptFn = (intr: Intr) => Promise<InterruptResponse>;

// Map a raw terminal answer to a decision. Accepts the short forms shown in the
// prompt (a / r / aa / rr) and the spelled-out words; anything unrecognized is a
// safe reject (fail-closed). Pure and exported so the four cases are unit-tested
// without readline plumbing. This prompt offers the options that need only
// the effect's name (EFFECT_WIDE_ROWS); the keys and words come from the
// shared table.
export function parsePromptAnswer(raw: string): PromptDecision {
  const choice = raw.trim().toLowerCase();
  const row = EFFECT_WIDE_ROWS.find((one) => one.key === choice || one.decision === choice);
  return row?.decision ?? "reject";
}

// An option as the one-line question shows it: "(a)pprove" when the word
// starts with its key, "(aa) approve-always" when it does not.
function inlineOption(row: PromptOptionRow): string {
  return row.decision.startsWith(row.key)
    ? `(${row.key})${row.decision.slice(row.key.length)}`
    : `(${row.key}) ${row.decision}`;
}

// Terminal prompts share ONE physical stdin, so concurrent interrupts (fork /
// race raising several at once) must be surfaced one at a time — two readline
// interfaces reading the same stdin would interleave and clobber each other.
// This process-global chain queues prompts so the user answers them in
// sequence. Process-global is correct here: it guards the terminal itself, not
// per-run state.
let promptQueue: Promise<unknown> = Promise.resolve();

// Serialize a prompt through the terminal queue (see promptQueue above).
function queuePrompt<T>(fn: () => Promise<T>): Promise<T> {
  const run = promptQueue.then(fn);
  // Keep the chain alive whether or not this prompt resolves cleanly.
  promptQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// Terminal approve/reject prompt used by the endpoint resolver. Falls back to
// reject (fail-closed) when stdin is not a TTY rather than hanging. Exported
// so the non-TTY fallback is unit-testable.
export async function terminalPrompt(intr: Intr): Promise<PromptDecision> {
  if (!defaultHost().terminal.isInteractive()) return "reject";
  return queuePrompt(async () => parsePromptAnswer(await askLine(approvalQuestion(intr))));
}

/** The text of the approve/reject question for `intr`. An interrupt whose
 *  answer cannot be remembered (a child process relayed it from an agent
 *  it called) is offered the two answers that decide it once. */
export function approvalQuestion(intr: Intr): string {
  const rows =
    rememberedAnswerKey(intr) === null
      ? EFFECT_WIDE_ROWS.filter((row) => row.covers === "nothing")
      : EFFECT_WIDE_ROWS;
  return formatInterruptPrompt(intr) + `${rows.map(inlineOption).join(" / ")}: `;
}

/** The text of the question for an interrupt that expects a value. */
export function valueQuestion(intr: Intr): string {
  return formatInterruptPrompt(intr) + `answer (empty line rejects): `;
}

// Terminal prompt for a value-expecting interrupt: the interrupt message IS
// the question, and the typed line becomes the approval value. Same non-TTY
// fail-closed contract as terminalPrompt.
export async function terminalValuePrompt(intr: Intr): Promise<InterruptResponse> {
  if (!defaultHost().terminal.isInteractive()) return reject();
  return queuePrompt(async () => parseValueAnswer(await askLine(valueQuestion(intr))));
}

// Map a typed line to a response for a value-expecting interrupt: the text is
// the approval value verbatim; an empty/whitespace-only line (including stdin
// EOF, which askLine surfaces as "") rejects. Pure and exported for tests.
export function parseValueAnswer(raw: string): InterruptResponse {
  return raw.trim() === "" ? reject() : approve(raw);
}

// Render the interrupt banner shown above the approve/reject question:
// effect name over a horizontal rule (both cyan), then the message in bold,
// then the interrupt's data pretty-printed — omitted entirely when there is
// none (null/undefined or an empty object). Exported for unit tests.
//
// The message can hold text from outside the program, such as an argument
// another agent sent to a served tool. Its control characters are replaced,
// so it cannot move the cursor or redraw the question. The data is already
// safe: JSON escapes them.
//
// An interrupt another agent raised gets one more line, under the rule:
// who raised it and where that agent runs (`describeInterruptSource`).
// Without it, another agent's `std::bash` would look like the program's
// own.
export function formatInterruptPrompt(intr: Intr): string {
  const rule = "─".repeat(Math.max(intr.effect.length, 36));
  const message = stripControlCharacters(intr.message);
  const source = intr.from ? [color.yellow(describeInterruptSource(intr.from))] : [];
  const lines = ["", color.cyan(intr.effect), color.cyan(rule), ...source, "", color.bold(message)];
  const hasData =
    intr.data != null && !(typeof intr.data === "object" && Object.keys(intr.data).length === 0);
  if (hasData) {
    // Best-effort: interrupt data is program-controlled and may not be
    // serializable (circular references, BigInt). The prompt must still
    // render — a throw here would crash the run right as it asks for a
    // decision.
    try {
      lines.push(JSON.stringify(intr.data, null, 2));
    } catch {
      lines.push(String(intr.data));
    }
  }
  lines.push("");
  return lines.join("\n");
}

// Ask one question on the terminal and return the typed line. Stdin EOF (^D,
// or a closed pipe) while the question is pending would otherwise leave the
// promise unsettled forever — the process would die with an "unsettled
// top-level await" instead of a decision — so it resolves to "" (which every
// caller parses to a safe reject).
function askLine(question: string): Promise<string> {
  return defaultHost().terminal.readLine(question);
}
