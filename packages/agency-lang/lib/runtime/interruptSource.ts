// Where an interrupt came from, as a person is shown it and as an answer
// is remembered for it. A leaf: it imports no runtime machinery, so every
// prompt can use it (interruptPrompts.ts, the owner's prompt in
// lib/serve/agent, std::policy's menu).
import { stripControlCharacters } from "@/utils/controlCharacters.js";
import type { InterruptSource } from "./interrupts.js";

/** The longest name shown. An agent's identity allows 64 characters, and a
 *  name a child process relayed has no limit of its own. */
const MAX_NAME_LENGTH = 64;

/** How many names of a chain are shown. */
const MAX_VIA_NAMES = 8;

const REPLACEMENT = "\u{fffd}";

// The bidi overrides and zero-width characters, which make text read as
// something other than what it is. The same set `stripControlChars` in
// interruptPromptOptions.ts removes.
const HIDDEN_CHARACTERS = /[\u{61c}\u{200b}-\u{200f}\u{202a}-\u{202e}\u{2066}-\u{2069}\u{feff}]/gu;

/** Text another program supplied, for one line a person reads in order to
 *  decide: control characters, newlines, tabs and hidden characters are
 *  replaced, so it cannot move the cursor or start a line of its own. */
function onOneLine(text: unknown): string {
  const plain = stripControlCharacters(typeof text === "string" ? text : "");
  return plain.replace(/[\n\t]/g, REPLACEMENT).replace(HIDDEN_CHARACTERS, REPLACEMENT);
}

/** A name an agent gave itself, quoted: a name cannot pass for the words
 *  around it, as `Hawk at http://bank.example` would. */
function quotedName(name: unknown): string {
  const shown = onOneLine(name);
  const cut = shown.length > MAX_NAME_LENGTH ? `${shown.slice(0, MAX_NAME_LENGTH)}\u{2026}` : shown;
  return cut === "" ? "an agent that gave no name" : JSON.stringify(cut);
}

function viaText(via: unknown): string {
  const names = Array.isArray(via) ? via : [];
  if (names.length === 0) {
    return "";
  }
  const shown = names.slice(0, MAX_VIA_NAMES).map(quotedName);
  const more = names.length > MAX_VIA_NAMES ? [`${names.length - MAX_VIA_NAMES} more`] : [];
  return ` (via ${[...shown, ...more].join(", ")})`;
}

/**
 * The one line every built-in prompt prints for an interrupt that another
 * agent raised:
 *
 *   From "Hawk" at http://mini.tailnet.ts.net:8700
 *   From "Hawk" at http://mini.tailnet.ts.net:8700 (via "Sparrow", "Wren")
 *   From "Hawk", through a child process
 *
 * The address is the one this program connected to. The names are what
 * the agents call themselves, so they are quoted and made safe to print.
 * No address means the interrupt reached this program through a child
 * process, which could not be asked to prove where it came from.
 */
export function describeInterruptSource(from: InterruptSource): string {
  const name = quotedName(from.name);
  const where =
    typeof from.address === "string"
      ? ` at ${onOneLine(from.address)}`
      : ", through a child process";
  return `From ${name}${where}${viaText(from.via)}`;
}

type MaybeFromAnother = { effect: string; from?: InterruptSource | null };

/** The key of a policy whose rules are for every effect. */
const EVERY_EFFECT = "*";

/** Whether an "always" answer can save a policy rule for an interrupt:
 *  its own code's, or one from an agent at an address this program
 *  connected to, which the rule names. One a child process relayed has no
 *  address a rule could name, so it is answered once, each time. So is one
 *  whose effect an agent named `*`: a rule saved under that name would be
 *  for every effect of the agent. */
export function canSaveRuleFor(intr: MaybeFromAnother): boolean {
  const from = intr.from ?? null;
  return from === null || (typeof from.address === "string" && intr.effect !== EVERY_EFFECT);
}

/** What an answer `agency run --interactive` remembers is kept under: the
 *  effect and the connection the interrupt came over, so "always" for the
 *  program's own `std::bash` covers no other agent's, and one agent's
 *  covers no other's. Null for an interrupt a child process relayed: its
 *  source is not known, so no answer is remembered for it. */
export function rememberedAnswerKey(intr: MaybeFromAnother): string | null {
  const from = intr.from ?? null;
  if (from === null) {
    return JSON.stringify([intr.effect]);
  }
  return typeof from.connection === "string"
    ? JSON.stringify([intr.effect, from.connection])
    : null;
}
