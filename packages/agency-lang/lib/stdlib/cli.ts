import * as readline from "readline";
import process from "process";
// The synchronous file operations of nodeHost, not host.files: the terminal UI is Node-only.
import { wholePath, stat, readText, writeText, mkdir } from "../host/node/nodeFiles.js";
import type { Host } from "../host/host.js";
import { callForOutcome } from "../runtime/call.js";
import { currentRun, type Run } from "../runtime/asyncContext.js";
import { withResumableScope } from "../runtime/resumableScope.js";
import { processSlot } from "../runtime/processSlot.js";
import { logReplTurn } from "./statelog.js";
import { modifiers, RESET, styles } from "@/utils/termcolors.js";
import { color, colors, bgColors } from "../utils/termcolors.js";
import { _promptsCommandPalette, type PaletteChoice } from "./prompts.js";
import { footerDivider, optionRows, type InterruptItem } from "./interruptRows.js";
import { visualWidth, wrapText } from "./layout/ansi.js";
import { escapedTurnText, hasInterrupts } from "../runtime/interrupts.js";
import {
  isAbortError,
  makeAbortCause,
  AgencyCancelledError,
  RunControlSignal,
} from "../runtime/errors.js";
import { exitProcessNow } from "../runtime/exitProcess.js";
import { herdrReporter, type HerdrReporter } from "./herdr.js";
import { buildCompleter, listDirUnder } from "./cliCompleter.js";
import { editInEditor, installEditorKey, type EditorKey } from "./cliEditor.js";
import { watchTypedLine, type TypedLine } from "./cliTypedLine.js";
import { watchHeldJobs } from "../runtime/jobs/jobEndWatcher.js";
import { jobEndLines, type JobEndLines } from "./cliJobLine.js";
import { readTokenSnapshot, type TokenSnapshot } from "./cliTokens.js";
// ---------------------------------------------------------------------------
// TS bridge for `std::ui/cli` — the line-mode REPL.
//
// Built on Node's `readline`: every prompt and reply is a plain line in
// the terminal's scrollback, so the user gets native search, copy and
// paste, link clicking, and history. There is no pinned status line
// and no live spinner.
//
// `std::ui/cli.repl()` calls `_runLineRepl(...)` here. The one-off
// prompts (`select`, `autocomplete`, `prompt`, `confirm`) are in
// `./prompts.ts`; `chooseOption` is Agency code in `stdlib/ui/cli.agency`.
// ---------------------------------------------------------------------------

/** Adapt either a plain JS function or an AgencyFunction-like callback
 *  passed across the bridge into an async callable. Uses
 *  `callForOutcome` so AgencyFunction values dispatch through the
 *  runtime's normal call path (handlers, ALS context, retries) rather
 *  than being invoked as raw JS, and so the interrupts of a turn that
 *  paused come back as a value for the REPL to print. */
async function callBridgeFn<T>(run: Run, fn: unknown, ...args: unknown[]): Promise<T> {
  return (await callForOutcome(run, fn, { type: "positional", args })) as T;
}

/** One-line summary of a multi-line buffer: its first line + a line count.
 *  Shared by the recall preview stored in history and the submit banner, so a
 *  recalled paste renders identically to when it was first pasted. */
function summarizeMultiline(text: string): string {
  const lines = text.split("\n");
  return `${lines[0]} … (${lines.length} lines)`;
}

/** A history entry on disk: a plain string (ordinary single-line input) or a
 *  collapsed multi-line paste stored as `{ preview, text }` — `preview` is the
 *  one-line form shown in readline recall, `text` the full buffer resubmitted
 *  on Enter. We never store a raw multi-line string in readline's history,
 *  because Node `readline` renders/recalls an embedded-newline line buffer
 *  incorrectly (the banner collides with its half-cleared rows). */
type HistoryRecord = string | { preview: string; text: string };

/** What `loadHistory` returns: the readline display list (newest-first, capped)
 *  plus a map from a collapsed paste's preview line back to its full text. */
type LoadedHistory = { entries: string[]; expansions: Record<string, string> };

/** Read `historyFile` (a JSON array of `HistoryRecord`s, oldest first) into the
 *  shape Node's `readline` expects: display entries newest-first, capped at
 *  `max`, plus the preview→full-text map for collapsed pastes. JSON (rather
 *  than one-entry-per-line) so a paste with embedded newlines round-trips
 *  instead of splitting into bogus entries. Returns empties on any I/O or parse
 *  error (or a non-array file) so a corrupt or missing file never breaks
 *  startup. */
function loadHistory(file: string, max: number): LoadedHistory {
  const empty: LoadedHistory = { entries: [], expansions: {} };
  if (!file) return empty;
  try {
    const located = wholePath(file);
    if (stat(located.root, located.target) === null) return empty;
    const parsed = JSON.parse(readText(located.root, located.target));
    if (!Array.isArray(parsed)) return empty;
    const entries: string[] = [];
    const expansions: Record<string, string> = {};
    for (const rec of parsed) {
      if (typeof rec === "string") {
        entries.push(rec);
      } else if (rec && typeof rec.preview === "string" && typeof rec.text === "string") {
        entries.push(rec.preview);
        expansions[rec.preview] = rec.text;
      }
    }
    // Disk is oldest-first; readline wants newest-first, capped.
    return { entries: entries.reverse().slice(0, max), expansions };
  } catch {
    return empty;
  }
}

/** Persist `history` (readline's newest-first order) to `file` as a JSON array
 *  of `HistoryRecord`s stored oldest-first, so re-loading yields identical
 *  chronology. An entry present in `expansions` is written as `{ preview, text }`
 *  so a collapsed paste round-trips with its full buffer; every other entry is
 *  written as a plain string. Creates parent dirs as needed. Swallows errors so
 *  a read-only HOME doesn't crash the REPL on exit. */
function saveHistory(
  file: string,
  history: string[],
  max: number,
  expansions: Record<string, string> = {},
): void {
  if (!file) return;
  try {
    const located = wholePath(file);
    mkdir(located.root, ".");
    const oldestFirst = history.slice(0, max).slice().reverse();
    const records: HistoryRecord[] = oldestFirst.map((entry) =>
      Object.prototype.hasOwnProperty.call(expansions, entry)
        ? { preview: entry, text: expansions[entry] }
        : entry,
    );
    const data = JSON.stringify(records, null, 2) + "\n";
    // writeText replaces the file by renaming a finished sibling over it, so
    // a crash mid-write cannot leave half-written JSON that would parse to
    // empty and wipe the user's history on the next load.
    writeText(located.root, located.target, data);
  } catch {
    // Ignore — best-effort persistence.
  }
}

/** Record a buffer the user wrote outside readline (in `/paste` or in their
 *  editor) into readline `history` for recall. `command` is the line readline
 *  recorded in its place, which is removed. A multi-line buffer is stored as
 *  a one-line preview (its full text kept in `expansions`) so readline never
 *  recalls a multi-line line buffer; a single-line buffer is stored verbatim. */
function recordPasteEntry(
  history: string[],
  buffer: string,
  expansions: Record<string, string>,
  command: string = "/paste",
): void {
  if (buffer.includes("\n")) {
    const preview = summarizeMultiline(buffer);
    recordHistoryEntry(history, preview, command);
    expansions[preview] = buffer;
  } else {
    recordHistoryEntry(history, buffer, command);
  }
}

/** Make `entry` the most-recent item in `history` (readline's newest-first
 *  array), removing the `command` readline added for it (e.g. `/paste`, which
 *  triggered the multi-line editor) and any earlier duplicate of `entry`. This
 *  is how a pasted buffer reaches up-arrow recall and persistence — readline
 *  never sees the buffer itself, only the `/paste` keystrokes. */
function recordHistoryEntry(history: string[], entry: string, command: string): void {
  for (let i = history.length - 1; i >= 0; i--) {
    // `command` is matched after trimming because readline stores the raw line
    // (`"/paste   "`), while the command itself is the trimmed form. `entry`
    // (the pasted buffer) is matched exactly — its surrounding whitespace is
    // content.
    if (history[i] === entry || history[i].trim() === command) history.splice(i, 1);
  }
  history.unshift(entry);
}

/** What the REPL prints for a turn's reply: a non-empty string as is,
 *  and a list of interrupts as the notice that the turn stopped on them.
 *  Anything else prints nothing. */
function replyOutput(reply: unknown): string | undefined {
  if (typeof reply === "string" && reply.length > 0) return reply;
  if (hasInterrupts(reply)) return escapedTurnText(reply);
  return undefined;
}

/** Drives the line-mode REPL loop. Per iteration: prompt → await
 *  user input → call `onSubmit` → print its reply (see `replyOutput`)
 *  → exit when `onSubmit` returns `false` or the user hits Ctrl+D /
 *  Ctrl+C at an idle prompt.
 *
 *  `status` is accepted but not rendered yet. It's not invoked here
 *  so AgencyFunction callbacks that have side effects don't fire
 *  unexpectedly.
 *
 *  Cancellation note: while `onSubmit` is awaited, the outer
 *  readline interface is idle, so nested `input()` calls (e.g. from
 *  `chooseOption`'s fallback path) can safely create their own
 *  readline interface on the same stdin. The `inputOverride` on the context
 *  hook routes them through *this* `rl` instead, which keeps history
 *  and line editing consistent across nested prompts.
 */
// ANSI SGR sequences for coloring user input. Only applied when stdout
// is a TTY so piped output (e.g. `agency ... | tee log.txt`) stays clean.
const USER_INPUT_COLOR = styles.cyan;
const COLOR_RESET = RESET;
const DIM = styles.dim;
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const SYNC_BEGIN = "\x1b[?2026h"; // DEC synchronized-update begin
const SYNC_END = "\x1b[?2026l"; // DEC synchronized-update end
const CLEAR_DOWN = "\x1b[0J"; // clear from cursor to end of screen
const MIN_FOOTER_WIDTH = 20;

// ---------------------------------------------------------------------------
// Bottom-region coordinator.
//
// Generalizes the "Thinking" spinner's single-line stdout monkeypatch (see
// `startSpinner`, which is folded onto this) into a footer of any number of
// lines pinned to the bottom of the terminal. While a region is installed,
// every OTHER write to process.stdout is redrawn ABOVE the footer as one
// atomic frame: erase the footer, emit the outside text into scrollback,
// redraw the footer beneath it. The "what" (which bytes to emit) lives in
// the pure `buildFrame`; the "how" (patching stdout, tracking rows) lives in
// the `installBottomRegion` shell.
// ---------------------------------------------------------------------------

/** Cursor moves that erase a footer of `rows` physical rows, leaving the
 *  cursor at column 0 of where the footer's first row began. Empty when
 *  there is no footer yet. */
function eraseRows(rows: number): string {
  if (rows === 0) {
    return "";
  }
  const moveUp = rows > 1 ? `\x1b[${rows - 1}A` : "";
  return `${moveUp}\r${CLEAR_DOWN}`;
}

type FrameCursor = "hide" | "show" | "keep";

type FrameSpec = {
  above: string | null;
  footerLines: string[];
  prevRows: number;
  columns: number;
  cursor: FrameCursor;
};

type FrameResult = { seq: string; rows: number };

function cursorSequence(cursor: FrameCursor): string {
  if (cursor === "hide") {
    return HIDE_CURSOR;
  }
  if (cursor === "show") {
    return SHOW_CURSOR;
  }
  return "";
}

function withTrailingNewline(text: string): string {
  if (text.endsWith("\n")) {
    return text;
  }
  return `${text}\n`;
}

/** Build ONE atomic terminal frame: erase the previous footer, optionally
 *  emit `above` into scrollback, then redraw the footer wrapped to width.
 *  Pure — the exact bytes and the new physical-row count are a function of
 *  the inputs, so the anti-flicker guarantees are unit-testable. */
function buildFrame(spec: FrameSpec): FrameResult {
  const width = Math.max(MIN_FOOTER_WIDTH, spec.columns - 1);
  const physical = spec.footerLines.flatMap((line) => wrapText(line, width));
  const above = spec.above === null ? "" : withTrailingNewline(spec.above);
  const seq =
    SYNC_BEGIN +
    eraseRows(spec.prevRows) +
    above +
    physical.join("\n") +
    cursorSequence(spec.cursor) +
    SYNC_END;
  return { seq, rows: physical.length };
}

export type BottomRegion = { refresh: () => void; teardown: () => void };

type RegionOptions = { hideCursor: boolean };

const NOOP_REGION: BottomRegion = { refresh: () => {}, teardown: () => {} };

// At most one bottom region owns process.stdout.write at a time. Folding the
// spinner onto this coordinator makes single-ownership structural rather
// than an ordering discipline.
let activeRegion: BottomRegion | null = null;

// Crash-safety: if the process exits while a region still hides the cursor,
// restore it. Registered once.
let cursorRestoreRegistered = false;
function registerCursorRestore(): void {
  if (cursorRestoreRegistered) {
    return;
  }
  cursorRestoreRegistered = true;
  process.once("exit", () => {
    if (activeRegion) {
      process.stdout.write(SHOW_CURSOR);
    }
  });
}

/** Decode a stdout chunk to text so it can be embedded in a frame. Handles
 *  the shapes `process.stdout.write` accepts: a string, a Buffer, or a raw
 *  Uint8Array. `String(uint8array)` would give comma-joined bytes, so both
 *  binary shapes are decoded with the caller's encoding (default utf8). */
function chunkToText(chunk: unknown, encoding?: BufferEncoding): string {
  if (typeof chunk === "string") {
    return chunk;
  }
  if (Buffer.isBuffer(chunk)) {
    return chunk.toString(encoding ?? "utf8");
  }
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk).toString(encoding ?? "utf8");
  }
  return String(chunk);
}

/** Pin `render()`'s lines to the bottom of the terminal. While installed,
 *  every other write to process.stdout is redrawn ABOVE the footer as one
 *  atomic frame (via `buildFrame`). No-op on non-TTY. `hideCursor` scopes
 *  cursor-hiding to callers that draw their own caret (the interrupt
 *  widget); the spinner leaves the cursor alone. */
export function installBottomRegion(
  render: () => string[],
  useTTY: boolean,
  options: RegionOptions = { hideCursor: false },
): BottomRegion {
  if (!useTTY) {
    return NOOP_REGION;
  }
  if (activeRegion) {
    activeRegion.teardown();
  }
  registerCursorRestore();

  const stdoutAny = process.stdout as unknown as {
    write: (chunk: any, ...rest: any[]) => any;
  };
  const realWrite = stdoutAny.write.bind(process.stdout);
  let rows = 0;
  let firstPaint = true;

  // `cb` is the caller's `write(..., cb)` completion callback, threaded to
  // the frame's realWrite so it fires when the frame (which carries the
  // caller's text) is flushed. The returned backpressure boolean reflects
  // the FRAME write, not the original chunk write.
  const paint = (above: string | null, cb?: (error?: Error | null) => void): boolean => {
    const hideNow = options.hideCursor && firstPaint;
    const frame = buildFrame({
      above,
      footerLines: render(),
      prevRows: rows,
      columns: process.stdout.columns || 80,
      cursor: hideNow ? "hide" : "keep",
    });
    firstPaint = false;
    rows = frame.rows;
    return realWrite(frame.seq, cb);
  };

  paint(null);
  // Preserve the `write(chunk, encoding?, cb?)` contract: decode with the
  // caller's encoding and forward the completion callback (dropping it
  // would hang callers that await it). Note: a partial-line write (no
  // trailing newline, or a `\r`-based progress bar) becomes its own line
  // under the footer — full-line tool traces are all that stream here.
  stdoutAny.write = (chunk: any, ...rest: any[]): boolean => {
    const encoding = typeof rest[0] === "string" ? (rest[0] as BufferEncoding) : undefined;
    const cb = rest.find((arg) => typeof arg === "function") as
      ((error?: Error | null) => void) | undefined;
    return paint(chunkToText(chunk, encoding), cb);
  };

  // Repaint on resize so a mid-prompt window change doesn't leave the next
  // frame erasing a stale row count (rows were measured at the old width).
  const onResize = (): void => {
    paint(null);
  };
  process.stdout.on("resize", onResize);

  const region: BottomRegion = {
    refresh: () => {
      paint(null);
    },
    teardown: () => {
      process.stdout.off("resize", onResize);
      stdoutAny.write = realWrite;
      const frame = buildFrame({
        above: null,
        footerLines: [],
        prevRows: rows,
        columns: process.stdout.columns || 80,
        cursor: options.hideCursor ? "show" : "keep",
      });
      realWrite(frame.seq);
      rows = 0;
      if (activeRegion === region) {
        activeRegion = null;
      }
    },
  };
  activeRegion = region;
  return region;
}

// ---------------------------------------------------------------------------
// Sticky interrupt prompt — pure core.
//
// The approval prompt shown mid-turn in line mode. Rendered as the bottom
// region so concurrent tool traces stream above it. Input is "type your
// answer, then Enter" (a bare `a` cannot disambiguate `a` from `aa`/`ap`,
// and a free-text reason can start with any letter). All decisions live in
// the pure `reduceInterrupt` state machine; the shell (`stickyInterruptPrompt`,
// added later) only wires keys to it and acts on the outcome.
// ---------------------------------------------------------------------------

type InterruptAction = "submit" | "cancel" | "exit" | "backspace" | { append: string } | null;

type KeyMeta = { name?: string; ctrl?: boolean; meta?: boolean };

/** Map a readline keypress to an interrupt-widget action. DELIBERATELY
 *  DIVERGES from classifyPasteKey: Ctrl+C is a hard "exit" (an approval
 *  prompt must quit, never soft-cancel-and-continue), Escape is a soft
 *  "cancel", and Enter is "submit" (there is no Ctrl+D submit). */
function classifyInterruptKey(sequence: unknown, key: KeyMeta | undefined): InterruptAction {
  const name = key?.name;
  if (key?.ctrl && name === "c") {
    return "exit";
  }
  if (name === "escape") {
    return "cancel";
  }
  if (name === "return" || name === "enter") {
    return "submit";
  }
  if (name === "backspace") {
    return "backspace";
  }
  const printable = typeof sequence === "string" && sequence.length > 0 && !key?.ctrl && !key?.meta;
  if (printable) {
    return { append: sequence as string };
  }
  return null;
}

type InterruptState = { buffer: string; notice: string };

type InterruptOutcome =
  | { kind: "pending" }
  | { kind: "resolve"; value: string }
  | { kind: "cancel" }
  | { kind: "exit" }
  | { kind: "reveal" };

type InterruptConfig = {
  validKeys: string[];
  allowFreeText: boolean;
  allowCancel: boolean;
  /** True when the footer is showing a cut-off body, so VIEW_KEY prints
   *  the whole of it instead of answering the prompt. */
  canReveal: boolean;
};

type InterruptStep = { state: InterruptState; outcome: InterruptOutcome };

const INITIAL_INTERRUPT_STATE: InterruptState = { buffer: "", notice: "" };
const INVALID_NOTICE = "not a valid option";

/** Interpret a committed buffer: an exact key match resolves; a non-empty
 *  buffer with free text allowed resolves as a reason; empty re-prompts
 *  silently (must-answer); invalid-without-free-text re-prompts with a
 *  notice. */
function submitInterrupt(state: InterruptState, config: InterruptConfig): InterruptStep {
  const answer = state.buffer.trim();
  // Checked before the option keys and before free text: a prompt whose
  // body is cut off reserves this key, and a one-letter reason is no
  // loss next to being able to read what you are approving.
  if (config.canReveal && answer === VIEW_KEY) {
    return { state: INITIAL_INTERRUPT_STATE, outcome: { kind: "reveal" } };
  }
  if (config.validKeys.includes(answer)) {
    return { state, outcome: { kind: "resolve", value: answer } };
  }
  if (config.allowFreeText && answer !== "") {
    return { state, outcome: { kind: "resolve", value: answer } };
  }
  const notice = answer === "" ? "" : INVALID_NOTICE;
  return { state: { buffer: state.buffer, notice }, outcome: { kind: "pending" } };
}

/** Pure state machine for the sticky interrupt prompt: given the current
 *  state and a key action, return the next state and an outcome. The
 *  imperative shell acts on the outcome; every decision lives here. */
function reduceInterrupt(
  state: InterruptState,
  action: InterruptAction,
  config: InterruptConfig,
): InterruptStep {
  if (action === "exit") {
    return { state, outcome: { kind: "exit" } };
  }
  if (action === "cancel") {
    if (config.allowCancel) {
      return { state, outcome: { kind: "cancel" } };
    }
    return { state, outcome: { kind: "pending" } };
  }
  if (action === "backspace") {
    return {
      state: { buffer: state.buffer.slice(0, -1), notice: "" },
      outcome: { kind: "pending" },
    };
  }
  if (action === "submit") {
    return submitInterrupt(state, config);
  }
  if (action !== null && typeof action === "object") {
    const cleaned = action.append.replace(/[\r\n]/g, "");
    return { state: { buffer: state.buffer + cleaned, notice: "" }, outcome: { kind: "pending" } };
  }
  return { state, outcome: { kind: "pending" } };
}

const INTERRUPT_BODY_MAX_LINES = 6;
// Typed like any other option. The widget owns it, so no caller has to
// offer it and no effect can take it for something else.
const VIEW_KEY = "v";
const VIEW_LABEL = "view it all";
const INTERRUPT_CARET = "▏";

type InterruptFooterInput = {
  title: string;
  body: string;
  items: InterruptItem[];
  allowFreeText: boolean;
  /** True when the raise wants a value, so typed text is the answer.
   *  Otherwise typed text is a rejection reason. */
  expectsValue?: boolean;
  state: InterruptState;
  columns: number;
  /** The terminal's height. The body shrinks so the whole footer fits in
   *  it. Leave it out for no limit beyond INTERRUPT_BODY_MAX_LINES. */
  rows?: number;
};

/** What decides how many body rows the footer shows. The shell and the
 *  renderer both pass this, so they agree on whether the body is cut. */
type FooterShape = Pick<
  InterruptFooterInput,
  "title" | "body" | "items" | "allowFreeText" | "columns" | "rows"
>;

// Rows the footer draws besides the title, body, and answers: the blank
// line and the divider, the body's ellipsis, the free-text hint, a notice,
// and the input line. A notice comes and goes with keystrokes, so its row
// is always kept free and the body does not change size as the user types.
// One more row stays free above the footer, so it never fills the whole
// screen and the newest line of output stays in view.
const FOOTER_FIXED_ROWS = 7;

function footerWidth(columns: number): number {
  return Math.max(MIN_FOOTER_WIDTH, columns - 1);
}

/** The width the footer wraps its body to: the footer's width, less the
 *  1-col indent. A table rendered wider than this gets wrapped again. */
function interruptBodyWidth(columns: number): number {
  return footerWidth(columns) - 1;
}

/** How many body rows fit: at most INTERRUPT_BODY_MAX_LINES, fewer when the
 *  terminal is too short for the title, the answers, and the fixed rows
 *  besides, and at least one. The answers are counted with the view item,
 *  which a cut body adds. */
function bodyRowCap(shape: FooterShape): number {
  if (shape.rows === undefined) {
    return INTERRUPT_BODY_MAX_LINES;
  }
  const width = footerWidth(shape.columns);
  const titleRows = shape.title === "" ? 0 : wrapText(` ${shape.title}`, width).length;
  const answerRows = optionRows(
    [...shape.items, { key: VIEW_KEY, label: VIEW_LABEL }],
    width - 1,
  ).length;
  const spare = shape.rows - titleRows - answerRows - FOOTER_FIXED_ROWS;
  return Math.max(1, Math.min(INTERRUPT_BODY_MAX_LINES, spare));
}

/** Body lines for the footer, capped to `cap` *physical* rows. Wrapping
 *  happens here (to the body width) so the cap bounds real screen rows —
 *  buildFrame re-wraps at the footer's width, but each line is already
 *  within it, so that is a no-op. Capping raw `\n` lines instead would let
 *  one very long line re-expand past the cap and blow out the pinned
 *  region. */
function bodyLines(shape: FooterShape): { lines: string[]; truncated: boolean } {
  if (shape.body === "") {
    return { lines: [], truncated: false };
  }
  const cap = bodyRowCap(shape);
  const wrapped = wrapText(shape.body, Math.max(1, interruptBodyWidth(shape.columns)));
  const lines = wrapped.slice(0, cap).map((line) => ` ${DIM}${line}${COLOR_RESET}`);
  const truncated = wrapped.length > cap;
  if (truncated) {
    lines.push(` ${DIM}…${COLOR_RESET}`);
  }
  return { lines, truncated };
}

/** True when this prompt's body does not fit the footer, so the widget
 *  offers VIEW_KEY. The shell and the renderer must agree on it. */
function bodyIsTruncated(shape: FooterShape): boolean {
  return bodyLines(shape).truncated;
}

/** Render the sticky approval prompt as footer lines. Pure. The real
 *  cursor is hidden by the widget, so the input line ends with a caret
 *  glyph. buildFrame wraps each line to width. */
function renderInterruptFooter(input: InterruptFooterInput): string[] {
  const width = footerWidth(input.columns);
  // A blank line, then the divider, set the prompt apart from the output
  // above it.
  const lines: string[] = ["", footerDivider(width, input.expectsValue === true)];
  if (input.title !== "") {
    lines.push(` ${input.title}`);
  }
  const body = bodyLines(input);
  body.lines.forEach((line) => lines.push(line));
  const items = body.truncated
    ? [...input.items, { key: VIEW_KEY, label: VIEW_LABEL }]
    : input.items;
  optionRows(items, width - 1).forEach((row) => lines.push(` ${row}`));
  if (input.allowFreeText) {
    const hint = input.expectsValue ? "or type your answer" : "or type a reason";
    lines.push(` ${DIM}${hint} · Enter to submit${COLOR_RESET}`);
  }
  if (input.state.notice !== "") {
    lines.push(` ${color.yellow(input.state.notice)}`);
  }
  lines.push(` > ${input.state.buffer}${INTERRUPT_CARET}`);
  return lines;
}

// ---------------------------------------------------------------------------
// Sticky interrupt prompt — imperative shell + bridge.
// ---------------------------------------------------------------------------

type InterruptOpts = {
  title: string;
  body: string;
  items: InterruptItem[];
  allowFreeText: boolean;
  allowCancel: boolean;
  expectsValue?: boolean;
};

/** Stop the "Thinking" spinner if the REPL has one running (which also
 *  frees the stdout patch before the widget installs its own region). */
function stopSpinnerIfRunning(): void {
  const stop = (globalThis as any).__agencyStopSpinner;
  if (typeof stop === "function") {
    stop();
  }
}

/** Assert raw mode so `_ttyWrite` receives keystrokes (see readMultiline
 *  for why). Returns a restore fn. No-op off a TTY. */
function assertRawMode(): () => void {
  const stdin = process.stdin as NodeJS.ReadStream & { setRawMode?: (mode: boolean) => void };
  if (!stdin.isTTY || !stdin.setRawMode) {
    return () => {};
  }
  const wasRaw = !!stdin.isRaw;
  stdin.setRawMode(true);
  return () => {
    if (stdin.setRawMode && stdin.isRaw !== wasRaw) {
      stdin.setRawMode(wasRaw);
    }
  };
}

/** The line-mode approval prompt. Renders `opts` as a pinned bottom footer
 *  and reads a typed line terminated by Enter. All decisions come from
 *  reduceInterrupt; this shell only wires keys → reducer → outcome and does
 *  the I/O. Resolves with the option key or a free-text reason; rejects
 *  with AgencyCancelledError on Escape (when allowCancel); exits 130 on
 *  Ctrl+C. Reuses the outer REPL's readline via `_ttyWrite` — no second
 *  readline, so none of _runPrompt's paused/raw restoration dance applies. */
function stickyInterruptPrompt(rl: readline.Interface, opts: InterruptOpts): Promise<string> {
  stopSpinnerIfRunning();
  const restoreRaw = assertRawMode();
  // Read at each keystroke, not once: the terminal can be resized while the
  // prompt is up, and the footer that offers the view key re-renders at the
  // new width, so the check has to move with it.
  const shape = (): FooterShape => ({
    title: opts.title,
    body: opts.body,
    items: opts.items,
    allowFreeText: opts.allowFreeText,
    columns: process.stdout.columns || 80,
    rows: process.stdout.rows || undefined,
  });
  const config = (): InterruptConfig => ({
    validKeys: opts.items.map((item) => item.key),
    allowFreeText: opts.allowFreeText,
    allowCancel: opts.allowCancel,
    canReveal: bodyIsTruncated(shape()),
  });
  let state = INITIAL_INTERRUPT_STATE;

  const region = installBottomRegion(
    () => renderInterruptFooter({ ...shape(), expectsValue: opts.expectsValue, state }),
    process.stdout.isTTY === true,
    { hideCursor: true },
  );

  const rlAny = rl as unknown as { _ttyWrite: (sequence: unknown, key: unknown) => void };
  const originalTtyWrite = rlAny._ttyWrite;

  return new Promise<string>((resolve, reject) => {
    const settle = (finish: () => void): void => {
      rlAny._ttyWrite = originalTtyWrite;
      region.teardown();
      restoreRaw();
      finish();
    };
    rlAny._ttyWrite = (sequence: unknown, key: unknown): void => {
      const action = classifyInterruptKey(sequence, key as KeyMeta | undefined);
      const step = reduceInterrupt(state, action, config());
      state = step.state;
      const outcome = step.outcome;
      if (outcome.kind === "exit") {
        settle(() => {});
        // Ctrl+C: leave at once, without waiting on log uploads.
        exitProcessNow(130);
        return;
      }
      if (outcome.kind === "cancel") {
        settle(() => reject(new AgencyCancelledError("cancelled by user")));
        return;
      }
      if (outcome.kind === "resolve") {
        settle(() => resolve(outcome.value));
        return;
      }
      if (outcome.kind === "reveal") {
        // Written through the patched stdout, so it lands in the
        // scrollback above the prompt, which stays up. The terminal's
        // own scrollback is what makes a long body readable.
        process.stdout.write(`\n${opts.body}\n`);
        return;
      }
      region.refresh();
    };
  });
}

/** Bridge for std::ui/cli's interruptChoice. Delegates to the sticky widget
 *  wired to the running line-mode REPL. The Agency side gates on
 *  _stickyInterruptAvailable first, so a missing hook is a programming
 *  error. */
export async function _interruptChoice(
  title: string,
  body: string,
  items: InterruptItem[],
  allowFreeText: boolean,
  allowCancel: boolean,
  expectsValue: boolean = false,
): Promise<string> {
  const hook = (globalThis as any).__agencyInterruptPrompt;
  if (typeof hook !== "function") {
    throw new Error("_interruptChoice: no active line-mode REPL");
  }
  return hook({ title, body, items, allowFreeText, allowCancel, expectsValue });
}

/** True when a line-mode REPL is running AND both ends are real terminals,
 *  so the pinned prompt can actually draw and read keystrokes. The hook is
 *  installed unconditionally by `_runLineRepl`, so without the TTY checks a
 *  non-TTY REPL would route here, draw nothing (installBottomRegion no-ops),
 *  and hang awaiting keystrokes that never reach `_ttyWrite`. Requiring both
 *  TTYs sends those runs to `chooseOption`'s non-TTY fallback instead
 *  (mirrors the `/paste` guard). */
export function _stickyInterruptAvailable(): boolean {
  return (
    typeof (globalThis as any).__agencyInterruptPrompt === "function" &&
    process.stdout.isTTY === true &&
    process.stdin.isTTY === true
  );
}

const SPINNERS = {
  line: {
    interval: 130,
    frames: ["-", "\\", "|", "/"],
  },
  rollingLine: {
    interval: 80,
    frames: ["/  ", " - ", " \\ ", "  |", "  |", " \\ ", " - ", "/  "],
  },

  star: {
    interval: 70,
    frames: ["✶", "✸", "✹", "✺", "✹", "✷"],
  },
  star2: {
    interval: 80,
    frames: ["+", "x", "*"],
  },
  bouncingBar: {
    interval: 80,
    frames: [
      "[    ]",
      "[=   ]",
      "[==  ]",
      "[=== ]",
      "[====]",
      "[ ===]",
      "[  ==]",
      "[   =]",
      "[    ]",
      "[   =]",
      "[  ==]",
      "[ ===]",
      "[====]",
      "[=== ]",
      "[==  ]",
      "[=   ]",
    ],
  },
  bouncingBall: {
    interval: 80,
    frames: [
      "( ●    )",
      "(  ●   )",
      "(   ●  )",
      "(    ● )",
      "(     ●)",
      "(    ● )",
      "(   ●  )",
      "(  ●   )",
      "( ●    )",
      "(●     )",
    ],
  },
  pong: {
    interval: 80,
    frames: [
      "▐⠂       ▌",
      "▐⠈       ▌",
      "▐ ⠂      ▌",
      "▐ ⠠      ▌",
      "▐  ⡀     ▌",
      "▐  ⠠     ▌",
      "▐   ⠂    ▌",
      "▐   ⠈    ▌",
      "▐    ⠂   ▌",
      "▐    ⠠   ▌",
      "▐     ⡀  ▌",
      "▐     ⠠  ▌",
      "▐      ⠂ ▌",
      "▐      ⠈ ▌",
      "▐       ⠂▌",
      "▐       ⠠▌",
      "▐       ⡀▌",
      "▐      ⠠ ▌",
      "▐      ⠂ ▌",
      "▐     ⠈  ▌",
      "▐     ⠂  ▌",
      "▐    ⠠   ▌",
      "▐    ⡀   ▌",
      "▐   ⠠    ▌",
      "▐   ⠂    ▌",
      "▐  ⠈     ▌",
      "▐  ⠂     ▌",
      "▐ ⠠      ▌",
      "▐ ⡀      ▌",
      "▐⠠       ▌",
    ],
  },
};

// Same braille frames the TUI's `_spinnerFrame` uses. Kept inline
// (not imported) so the line-mode bridge doesn't depend on the TUI
// bridge module.
const SPINNER_FRAMES = SPINNERS.line.frames;
const SPINNER_INTERVAL_MS = SPINNERS.line.interval;

/**
 * Start a single-line "Thinking Ns" spinner as a one-line bottom region.
 * Returns a stop function that removes the region. The spinner is now a
 * client of `installBottomRegion`: outside writes (tool traces) redraw
 * above it automatically, and there is exactly one owner of the bottom of
 * the screen. It does NOT hide the cursor (default RegionOptions). No-op
 * on non-TTY: returns an immediate stop function so piped runs don't get
 * spinner frames in their logs.
 */
function startSpinner(useTTY: boolean): () => void {
  if (!useTTY) {
    return () => {};
  }
  const startedAt = Date.now();
  const render = (): string[] => {
    const elapsedMs = Date.now() - startedAt;
    const elapsedSec = Math.floor(elapsedMs / 1000);
    const frameIndex = Math.floor(elapsedMs / SPINNER_INTERVAL_MS) % SPINNER_FRAMES.length;
    return [`${DIM}${SPINNER_FRAMES[frameIndex]} Thinking ${elapsedSec}s${COLOR_RESET}`];
  };
  const region = installBottomRegion(render, useTTY);
  const timer = setInterval(() => region.refresh(), SPINNER_INTERVAL_MS);
  return (): void => {
    clearInterval(timer);
    region.teardown();
  };
}

// The palette from `setSlashPalette`. Module state, so a checkpoint restore
// leaves it alone.
let registeredPalette: unknown = null;

export function _setSlashPalette(paletteCommands: unknown): void {
  registeredPalette = paletteCommands;
}

/** The palette a REPL uses: the one passed to `repl(...)`, else the
 *  registered one. */
export function _slashPalette(paletteCommands: unknown): [string, string][] {
  return paletteEntries(paletteCommands ?? registeredPalette);
}

/**
 * After each successful turn, project the agent's `status` callback
 * into a single-line dim footer:
 *
 *     ─── agency-agent · $0.0143 · /help for commands ───
 *
 * The callback returns `{left, right, context}` (same shape the TUI
 * uses for its status bar). Non-empty parts are joined with `·`.
 * No-op on non-TTY so piped logs stay free of decoration. A failure
 * inside the callback is swallowed — the footer is informational and
 * must never break a successful turn.
 */
/**
 * Convert the `paletteCommands` map the agent passes (e.g.
 * `{"/exit": "Exit", "/clear": "Clear", ...}`) into a stable
 * `[key, description][]` list, filtering anything that doesn't
 * look like a slash command. Returns `[]` for nullish / non-object
 * inputs so callers don't have to null-check.
 */
function paletteEntries(paletteCommands: unknown): [string, string][] {
  if (!paletteCommands || typeof paletteCommands !== "object") {
    return [];
  }
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(paletteCommands as Record<string, unknown>)) {
    if (typeof k !== "string" || !k.startsWith("/")) continue;
    out.push([k, typeof v === "string" ? v : ""]);
  }
  return out;
}

/**
 * Open the slash palette, a `prompts.autocomplete` modal over the
 * commands. Triggered when the user presses `/` at an empty prompt (see
 * `installSlashTrigger`). It uses the same `prompts` machinery as the
 * interrupt UI, so the palette and the policy picker look alike. Enter
 * runs the highlighted command; Tab, or a space after some filter text,
 * fills it in at the prompt (see `_promptsCommandPalette`).
 *
 * Returns null when the user cancelled or the palette is empty.
 */
async function openSlashPalette(entries: [string, string][]): Promise<PaletteChoice | null> {
  if (entries.length === 0) return null;
  const items = entries.map(([key, label]) => ({ key, label }));
  return _promptsCommandPalette(items);
}

/** Open the slash palette and repair readline history around it. Selecting a
 *  command via the palette otherwise litters history with junk: the `/` trigger
 *  commits `"/"`, and the modal's filter keystrokes leak through the shared
 *  stdin so the confirming Enter commits a fragment like `"pa"` too. `mark` is
 *  where history stood the instant `/` was pressed (captured by the trigger);
 *  everything added since is rolled back. A command run with Enter is recorded
 *  as one clean entry (e.g. `"/paste"`). A filled command is not recorded,
 *  since readline records the line once the user submits it with arguments.
 *  Returns null if cancelled. */
async function pickFromSlashPalette(
  rl: readline.Interface,
  palette: [string, string][],
  mark: number,
): Promise<PaletteChoice | null> {
  const picked = await openSlashPalette(palette);
  const history = (rl as unknown as { history?: string[] }).history;
  const ran = picked != null && !picked.fill ? picked.command : null;
  if (history) repairSlashHistory(history, mark, ran);
  return picked;
}

/** What the REPL loop does after the slash palette. `run` is a command to
 *  run as if the user had typed it, or null to prompt again. `prefill` is
 *  the text the next prompt opens with. */
type SlashOutcome = { prefill: string; run: string | null };

/** Open the slash palette for a bare `/`. A cancel prompts again with an
 *  empty line, and Enter runs the picked command. A fill prompts again with
 *  the command and a space. The palette erased itself, so this erases the
 *  `> /` row above it, and the prompt redraws there as `> /rename `. */
async function slashOutcome(
  rl: readline.Interface,
  palette: [string, string][],
  mark: number,
  useTTY: boolean,
): Promise<SlashOutcome> {
  const picked = await pickFromSlashPalette(rl, palette, mark);
  if (picked == null) return { prefill: "", run: null };
  if (!picked.fill) return { prefill: "", run: picked.command };
  if (useTTY) process.stdout.write(eraseRows(2));
  return { prefill: `${picked.command} `, run: null };
}

/** Roll back the entries the slash palette polluted — `"/"` plus any leaked
 *  filter keystrokes, i.e. everything added since `mark` — and, when a command
 *  was picked, record it as one clean entry. `history` is readline's
 *  newest-first array, mutated in place. A `mark` of -1 (no trigger fired)
 *  skips the rollback. */
function repairSlashHistory(history: string[], mark: number, picked: string | null): void {
  if (mark >= 0) {
    // Newest-first array, so entries added since `mark` sit at the front.
    history.splice(0, Math.max(0, history.length - mark));
  }
  if (picked != null) recordHistoryEntry(history, picked, picked);
}

/**
 * Intercept `/` at an empty readline buffer and synthesize a submit
 * so the loop's slash-trigger fires immediately — no Enter required.
 * When the buffer is non-empty (e.g. typing `/etc/foo` after some
 * other text), the keystroke passes through normally. Returns a
 * teardown that restores the original `_ttyWrite`.
 *
 * The submit waits one turn of the event loop. A paste arrives as one
 * chunk, and readline handles every key in a chunk before that turn
 * ends, so a pasted `/review-pr https://…` is all in the buffer by
 * then. The trigger fires only if the buffer still holds just `/`, so
 * the pasted line stays at the prompt, arguments and all.
 *
 * Overriding `_ttyWrite` is the standard pattern for layered key
 * handling on top of readline (used by inquirer, enquirer, etc.).
 * No-op on non-TTY or empty palette.
 */
function installSlashTrigger(
  rl: readline.Interface,
  entries: [string, string][],
  useTTY: boolean,
  onTrigger: () => void,
): () => void {
  if (!useTTY || entries.length === 0) return () => {};
  const rlAny = rl as unknown as {
    _ttyWrite: (s: unknown, key: { name?: string; sequence?: string }) => void;
    line: string;
    cursor: number;
  };
  const originalTtyWrite = rlAny._ttyWrite;
  rlAny._ttyWrite = function (
    this: typeof rlAny,
    s: unknown,
    key: { name?: string; sequence?: string },
  ): void {
    const isSlash = key && (key.sequence === "/" || key.name === "slash");
    const startsLine = isSlash && (this.line ?? "") === "";
    originalTtyWrite.call(this, s, key);
    if (!startsLine) return;
    setImmediate(() => {
      if (this.line !== "/") return;
      // Mark where history stands *before* the synthesized submit commits "/",
      // so the bare-`/` branch can roll back that "/" plus any palette-filter
      // keystrokes that leak in while the modal is open.
      onTrigger();
      // Synthesize Enter so the pending `rl.question` resolves with "/".
      // The main loop sees it and opens `openSlashPalette`.
      originalTtyWrite.call(this, "\r", { name: "return" });
    });
  };
  return (): void => {
    rlAny._ttyWrite = originalTtyWrite;
  };
}

/**
 * While a turn is in flight, intercept a bare Esc keypress and invoke
 * `onEscape` (which cancels the current request). Other keys pass through
 * to readline as usual, so type-ahead still works. Returns a teardown that
 * restores the original `_ttyWrite`; the caller MUST call it once the turn
 * settles so idle-prompt Esc behaves normally again. No-op on non-TTY.
 *
 * Only a bare Esc fires: readline parses Esc to `key.name === "escape"`,
 * while arrow keys and other escape sequences parse to their own names
 * (`up`, `down`, ...), so they don't trip the cancel.
 */
function installCancelKey(
  rl: readline.Interface,
  useTTY: boolean,
  onEscape: () => void,
): () => void {
  if (!useTTY) return () => {};
  const rlAny = rl as unknown as {
    _ttyWrite: (s: unknown, key: { name?: string; sequence?: string }) => void;
  };
  const originalTtyWrite = rlAny._ttyWrite;
  rlAny._ttyWrite = function (
    this: typeof rlAny,
    s: unknown,
    key: { name?: string; sequence?: string },
  ): void {
    if (key && key.name === "escape") {
      onEscape();
      return;
    }
    originalTtyWrite.call(this, s, key);
  };
  return (): void => {
    rlAny._ttyWrite = originalTtyWrite;
  };
}

/**
 * Snapshot of the per-turn stats `_runLineRepl` collects before
 * calling `onSubmit` and after it returns. `printFooter` projects the
 * delta into the footer so the user can see at a glance how many
 * tokens flowed and how long it took.
 *
 * `inputTokens` / `outputTokens` are read from the `GlobalStore`'s
 * `__tokenStats` slot — the same place `getTokens()` ultimately reads
 * from, but with the input/output breakdown the single
 * `localTokens` counter doesn't surface. `elapsedMs` is plain
 * wall-clock from `Date.now()` deltas.
 *
 * Originally added so a future "agent stopped mid-sentence" bug shows
 * a non-zero `↓0` output-token count next to the cut-off reply — that
 * makes a "real LLM truncation" vs. "our render pipeline ate it"
 * diagnosis a one-second glance instead of a 30-minute log dive.
 */
type TurnStats = {
  elapsedMs: number;
  inputTokens: number;
  outputTokens: number;
  // Distinct models that did work during the turn, ordered by spend
  // descending (most expensive first). Empty when no model is known.
  models: string[];
};

/** Distinct models whose token count grew between two snapshots, ordered
 *  by cost spent during the turn (descending), name as tiebreak. This is
 *  what the footer lists after the per-turn token/time stats. */
function modelsUsedThisTurn(before: TokenSnapshot, after: TokenSnapshot): string[] {
  const used: { name: string; cost: number }[] = [];
  for (const [name, a] of Object.entries(after.models)) {
    const b = before.models[name];
    const tokenDelta = a.tokens - (b?.tokens ?? 0);
    const costDelta = a.cost - (b?.cost ?? 0);
    // A model "did work this turn" if its tokens OR cost grew. With
    // current providers every call adds tokens, so the cost check is a
    // belt-and-suspenders guard against a (hypothetical) zero-token but
    // non-zero-cost call being silently dropped from the footer.
    if (tokenDelta > 0 || costDelta > 0) used.push({ name, cost: costDelta });
  }
  used.sort((x, y) => y.cost - x.cost || (x.name < y.name ? -1 : 1));
  return used.map((u) => u.name);
}

/** Format a token count as a short, human-readable string. Below 1000
 *  we show the exact count; at 1k+ we drop to a one-decimal `1.2k` so
 *  the footer doesn't fight for column space on long turns. */
function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  return `${(n / 1000).toFixed(1)}k`;
}

/** Format an elapsed wall-clock duration. Under a minute we show
 *  fractional seconds (`3.2s`); past that we drop to whole minutes +
 *  seconds (`1m 45s`). */
function fmtElapsed(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSec = Math.floor(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${secs}s`;
}

/** Render the per-turn model list for the footer. The list is already
 *  ordered by spend descending; we show at most `FOOTER_MODEL_CAP` and
 *  collapse the rest to `+N more` so a turn that touched many models
 *  can't blow out the single-line footer. (Use `/cost` for the full
 *  per-model breakdown.) */
const FOOTER_MODEL_CAP = 3;
// Known GGUF quantization suffixes (e.g. `.Q4_K_M`, `.Q8_0`, `.IQ4_XS`, `.F16`).
// Conservative on purpose: only strip a trailing segment that clearly names a
// quant, so a real model-name segment (e.g. `…-v1.5`, `…-7B`) is left intact.
const QUANT_SUFFIX = /\.(?:I?Q\d[\w]*|F16|F32|BF16)$/i;

/** A readable footer label for a model. Hosted model IDs pass through
 *  unchanged; a local GGUF path/filename is reduced to its model name —
 *  `…/hf_unsloth_SmolLM2-135M-Instruct.Q4_K_M.gguf` → `SmolLM2-135M-Instruct` —
 *  by taking the basename and dropping node-llama-cpp's `hf_<user>_` prefix,
 *  the `.gguf` extension, and the quant suffix. */
function prettyModel(name: string): string {
  if (!name.endsWith(".gguf")) return name;
  const base = (name.split(/[\\/]/).pop() ?? name).replace(/\.gguf$/, "");
  return base.replace(/^hf_[^_]+_/, "").replace(QUANT_SUFFIX, "");
}

function fmtModels(models: string[]): string {
  const pretty = models.map(prettyModel);
  if (pretty.length <= FOOTER_MODEL_CAP) return pretty.join(", ");
  const shown = pretty.slice(0, FOOTER_MODEL_CAP).join(", ");
  return `${shown} +${pretty.length - FOOTER_MODEL_CAP} more`;
}

/** What one turn used, for the footer. */
function turnStats(startMs: number, before: TokenSnapshot, after: TokenSnapshot): TurnStats {
  return {
    elapsedMs: Date.now() - startMs,
    inputTokens: after.inputTokens - before.inputTokens,
    outputTokens: after.outputTokens - before.outputTokens,
    models: modelsUsedThisTurn(before, after),
  };
}

async function printFooter(
  run: Run,
  status: unknown,
  useTTY: boolean,
  turn: TurnStats | null = null,
): Promise<void> {
  if (!useTTY || status == null) return;
  let info: { left?: unknown; right?: unknown; context?: unknown } | null;
  try {
    info = (await callBridgeFn(run, status)) as typeof info;
  } catch {
    return;
  }
  if (!info || typeof info !== "object") return;
  const parts: string[] = [];
  for (const key of ["left", "right", "context"] as const) {
    const v = info[key];
    if (typeof v === "string" && v.length > 0) parts.push(v);
  }
  // Prepend the per-turn stats so they read left-to-right: tokens
  // up, tokens down, elapsed, then the model that produced the turn.
  // `↑` / `↓` are universal arrow glyphs (no terminal font tantrums).
  // Skipped when `turn` is omitted (e.g. older callers / tests); the
  // model is appended only when known.
  if (turn) {
    let stats = `↑${fmtTokens(turn.inputTokens)} ↓${fmtTokens(turn.outputTokens)} ${fmtElapsed(turn.elapsedMs)}`;
    if (turn.models.length > 0) stats += ` · ${fmtModels(turn.models)}`;
    parts.unshift(stats);
  }
  if (parts.length === 0) return;
  const text = parts.join(" · ");
  process.stdout.write(`${DIM}─── ${text} ───${COLOR_RESET}\n`);
}

/** Install the process-global hooks the line-mode REPL exposes while it
 *  runs, each bound to this session's `readline`, and return a restore fn
 *  that puts back whatever was there before. Encapsulated so `_runLineRepl`
 *  stays focused on the loop rather than hook bookkeeping.
 *
 *  - `__agencyStopSpinner` — pause the "Thinking" timer while a line-mode
 *    prompt bridge (select / autocomplete / prompt / confirm) has the user;
 *    they bypass `inputOverride` (no readline) but must still stop it.
 *  - `__agencyClearHistory` — wipe this session's live recall (`rl.history`,
 *    a Node object owned by the running readline) plus the collapsed-paste
 *    expansions. The persisted file is cleared separately by `_clearHistory`.
 *  - `__agencyInterruptPrompt` — the sticky interrupt prompt exposed to
 *    std::policy (interruptChoice → _interruptChoice), reusing THIS readline.
 *    Herdr sees the agent as blocked while it is up.
 *  - `__agencyHerdrSession` — tell Herdr which saved session the pane holds
 *    and how to reopen it (`_sessionOnSubmit` calls it after each save).
 *  - `__agencyLineWasTyped` — whether the current line was typed and
 *    entered by hand (`_lineWasTyped` reads it). */
function installReplGlobals(
  rl: readline.Interface,
  expansions: Record<string, string>,
  stopActiveSpinner: () => void,
  herdr: HerdrReporter,
  typedLine: TypedLine,
): () => void {
  const globalObj = globalThis as any;
  const prevLineWasTyped = globalObj.__agencyLineWasTyped;
  globalObj.__agencyLineWasTyped = typedLine.wasTyped;
  const prevStopSpinner = globalObj.__agencyStopSpinner;
  const prevClearHistory = globalObj.__agencyClearHistory;
  const prevInterruptPrompt = globalObj.__agencyInterruptPrompt;
  const prevHerdrSession = globalObj.__agencyHerdrSession;

  globalObj.__agencyStopSpinner = stopActiveSpinner;
  globalObj.__agencyClearHistory = () => {
    const history = (rl as unknown as { history?: string[] }).history;
    if (history) {
      history.length = 0;
    }
    for (const key of Object.keys(expansions)) {
      delete expansions[key];
    }
  };
  globalObj.__agencyInterruptPrompt = (opts: InterruptOpts) =>
    herdr.whileBlocked(opts.title, () => stickyInterruptPrompt(rl, opts));
  globalObj.__agencyHerdrSession = herdr.setSession;

  return () => {
    globalObj.__agencyLineWasTyped = prevLineWasTyped;
    globalObj.__agencyStopSpinner = prevStopSpinner;
    globalObj.__agencyClearHistory = prevClearHistory;
    globalObj.__agencyInterruptPrompt = prevInterruptPrompt;
    globalObj.__agencyHerdrSession = prevHerdrSession;
  };
}

/**
 * Route nested `input()` calls through the REPL's readline. The `_input`
 * impl in `builtins.ts` checks `ctx.inputOverride` before creating its own
 * interface; routing through `rl` here means `chooseOption`'s fallback
 * prompts share line-edit + history with the main REPL instead of
 * contending for stdin with a second readline. Stops any running spinner
 * first: "Thinking" is wrong while the agent waits on a human. Installed on
 * THIS execution's context (not globalThis) so the override lives and dies
 * with the run that owns the readline. Returns the function that puts the
 * previous override back.
 */
function routeInputThroughRepl(
  replCtx: Run["ctx"],
  rl: readline.Interface,
  herdr: HerdrReporter,
  stopActiveSpinner: () => void,
  jobLines: JobEndLines,
): () => void {
  const prevOverride = replCtx.inputOverride;
  replCtx.inputOverride = (p: string): Promise<string> => {
    stopActiveSpinner();
    const ask = () =>
      new Promise<string>((resolve) => {
        rl.question(p, (answer) => resolve(answer));
      });
    return herdr.whileBlocked(p.trim(), () => jobLines.whileAsking(ask));
  };
  return () => {
    replCtx.inputOverride = prevOverride;
  };
}

// A line the next REPL prompt takes as submitted, once, without reading
// one or printing its banner. A program that restores a checkpoint taken
// in the middle of a turn sets it: the REPL starts again after the
// restore, and its first submit picks that turn up. It is submitted even
// when empty, since the turn it picks up does not read the line. It is
// kept outside the execution model, so the restore leaves it alone.
const replResubmit = processSlot<string | null>("agency.replResubmit", () => null);

export function _setReplResubmit(line: string): void {
  replResubmit.set(line);
}

function takeReplResubmit(): string | null {
  const line = replResubmit.get();
  replResubmit.set(null);
  return line;
}

/** The line a person submitted, shown above the turn it starts. */
function writeUserBanner(line: string): void {
  const banner = line.includes("\n")
    ? ` User: ${summarizeMultiline(line)} \n`
    : ` User: ${line} \n`;
  process.stdout.write(color.bgBrightBlack.darkBlack(banner));
}

/** The readline interface the REPL reads lines with, holding the saved
 *  history, and the full text of each paste the history shows as one line. */
function openPrompt(
  historyFile: string,
  historyMax: number,
  palette: [string, string][],
  host: Host,
): { rl: readline.Interface; expansions: Record<string, string> } {
  const { entries: initialHistory, expansions } = loadHistory(historyFile, historyMax);
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
    history: initialHistory,
    historySize: historyMax,
    removeHistoryDuplicates: true,
    // A lone Esc is ambiguous (it's also the lead byte of escape sequences
    // like arrow keys), so readline waits `escapeCodeTimeout` ms before
    // delivering it as the `escape` key. The 500ms default made Esc-to-
    // cancel feel laggy (~1s). 50ms keeps cancellation snappy while still
    // leaving ample time for a real escape sequence's bytes — which arrive
    // in one burst on a local TTY — to be parsed as a sequence.
    escapeCodeTimeout: 50,
    // Tab completes a slash command or an `@file` mention. Submitting a
    // bare `/` opens the `prompts.autocomplete` picker (see
    // `openSlashPalette`); Tab is the shell idiom for the same list.
    completer: buildCompleter(palette, listDirUnder(host)),
  });
  return { rl, expansions };
}

export async function _runLineRepl(
  status: unknown,
  onSubmit: unknown,
  prompt: string,
  historyFile: string,
  historyMax: number,
  paletteCommands: unknown,
  herdrName: string,
): Promise<unknown> {
  const run = currentRun();
  const palette = _slashPalette(paletteCommands);
  const { rl, expansions } = openPrompt(historyFile, historyMax, palette, run.ctx.host);

  // Color the prompt + everything the user types in bright blue. The
  // SGR state set by the prompt persists through readline's
  // character-by-character echo of typed input, and we emit
  // `COLOR_RESET` immediately after `rl.question` resolves so the
  // agent's reply (and any tool-call output) prints in the default
  // color. No-op on non-TTY so logs / pipes stay free of escape codes.
  // Split the two: `useTTY` gates terminal-interactive features (the
  // `/` slash-trigger override on readline, the "Thinking" spinner)
  // and must NOT depend on `NO_COLOR`. `useColor` additionally
  // suppresses SGR sequences when the user has opted out of color.
  const useTTY = process.stdout.isTTY === true;
  const useColor = useTTY && process.env.NO_COLOR !== "1";
  const coloredPrompt = useColor ? `${USER_INPUT_COLOR}${prompt}` : prompt;

  // Tracks the spinner that's currently running for an in-flight
  // turn, if any. Lifted out of the loop so the
  // `inputOverride` callback (fired by nested `input()` /
  // `chooseOption` fallback) can stop the spinner the moment the
  // agent needs the user — "Thinking" is wrong while we're waiting
  // on a human, and the spinner would otherwise overdraw the policy
  // prompt block.
  let activeStopSpinner: (() => void) | null = null;
  const stopActiveSpinner = (): void => {
    if (activeStopSpinner) {
      activeStopSpinner();
      activeStopSpinner = null;
    }
  };

  const replCtx = run.ctx;
  const herdr = herdrReporter(process.env, herdrName);
  const jobLines = jobEndLines(rl, process.stdout, { useTTY, useColor });
  const restoreInput = routeInputThroughRepl(replCtx, rl, herdr, stopActiveSpinner, jobLines);

  // Install the process-global hooks this REPL exposes while it runs
  // (spinner-stop, clear-history, sticky interrupt prompt, Herdr session),
  // each bound to this session. Restored on exit via the returned fn.
  const typedLine = watchTypedLine(rl as never, useTTY, setImmediate);
  const restoreReplGlobals = installReplGlobals(
    rl,
    expansions,
    stopActiveSpinner,
    herdr,
    typedLine,
  );

  // `/` at an empty prompt synthesizes Enter so the bare-`/` branch
  // in the loop body fires immediately and opens the palette modal. The
  // trigger records where history stood the instant `/` was pressed, so the
  // branch can roll back the junk entries the palette would otherwise leave.
  let slashHistoryMark = -1;
  const teardownSlashTrigger = installSlashTrigger(rl, palette, useTTY, () => {
    const h = (rl as unknown as { history?: string[] }).history;
    slashHistoryMark = h ? h.length : 0;
  });
  // Ctrl+G at the prompt opens `$EDITOR` on what was typed.
  const editorKey = installEditorKey(rl, useTTY);
  // Text the next prompt opens with: a command filled in from the palette.
  let prefill = "";
  // The list is read on every poll, so a job started in any branch, or one
  // that came back from a checkpoint, gets its line.
  const stopWatchingJobs = watchHeldJobs({
    host: replCtx.host,
    held: () => replCtx.heldJobs,
    ended: jobLines.jobEnded,
  });
  /** One round: read a line, run it, print the reply. `stop` ends the REPL. */
  const round = async (stop: () => void): Promise<void> => {
    const lineRun = currentRun();
    let line: string;
    const resubmitted = takeReplResubmit();
    herdr.report("idle");
    try {
      editorKey.atPrompt(true);
      jobLines.setOwner("prompt");
      line = resubmitted ?? (await askLine(rl, coloredPrompt, prefill));
      // The palette, `/paste`, or `$EDITOR` may own the terminal next.
      jobLines.setOwner("other");
      prefill = "";
    } catch {
      // Ctrl+D (EOT) or Ctrl+C at idle: readline emits `close`,
      // we treat that as a clean exit. The color reset guards
      // against leaving the user's shell in bright blue if we
      // exited mid-prompt.
      if (useColor) process.stdout.write(COLOR_RESET);
      process.stdout.write("\n");
      stop();
      return;
    }
    // Reset SGR so the agent's reply prints in the default color;
    // see comment on `USER_INPUT_COLOR` above for why.
    if (useColor) process.stdout.write(COLOR_RESET);
    editorKey.atPrompt(false);
    line = lineOrEdited(rl, editorKey, typedLine, line, expansions);
    let trimmed = line.trim();
    if (trimmed.length === 0 && resubmitted === null) return;
    // A recalled multi-line paste comes back as its one-line preview (that's
    // all readline ever held for it); expand it to the full buffer so the
    // turn and the banner see the original text. Storing the preview rather
    // than the raw buffer is what keeps readline from ever recalling a
    // multi-line line buffer — which it renders incorrectly, colliding with
    // the banner.
    if (Object.prototype.hasOwnProperty.call(expansions, line)) {
      line = expansions[line];
      trimmed = line.trim();
    }
    // A bare `/` (sent at once by `installSlashTrigger`) opens the palette.
    if (trimmed === "/" && palette.length > 0) {
      const outcome = await slashOutcome(rl, palette, slashHistoryMark, useTTY);
      slashHistoryMark = -1;
      prefill = outcome.prefill;
      if (outcome.run == null) return;
      line = outcome.run;
      trimmed = outcome.run;
    }

    // `/paste` (built-in, à la Node's `.editor`): open the multi-line
    // editor and submit the whole buffer as one message. Requires an
    // interactive TTY on BOTH ends: stdout so we can draw the editor,
    // and **stdin** so there are keystrokes to drive it. If stdin is
    // piped (even when stdout is still a TTY, as in a Unix pipeline),
    // entering the editor would hang waiting for keys that never come,
    // so fall through and let `/paste` reach the agent verbatim.
    if (trimmed === "/paste" && useTTY && process.stdin.isTTY) {
      typedLine.notTyped();
      const buffer = await pastedBuffer(rl, useColor, expansions);
      if (buffer === null) return;
      line = buffer;
      trimmed = buffer;
    }

    if (resubmitted === null) writeUserBanner(line);

    let reply: unknown;
    // Snapshot wall-clock and the cumulative token counters before
    // the turn so we can render input/output token deltas + elapsed
    // in the footer. `readTokenSnapshot` is safe under failure —
    // it returns zeros if the runtime context or token-stats slot
    // is missing, so the footer never breaks a working turn.
    const turnStartMs = Date.now();
    const tokensBefore = readTokenSnapshot(lineRun.ctx);
    activeStopSpinner = startSpinner(useTTY);
    herdr.report("working");
    jobLines.setOwner("turn");

    // Esc cancels the in-flight request. The watcher calls `ctx.cancel`,
    // which aborts the active LLM fetch; an AgencyCancelledError then
    // propagates out of `onSubmit` and is caught below. Torn down in the
    // `finally` so idle-prompt Esc is unaffected.
    const teardownCancelKey = installCancelKey(rl, useTTY, () => {
      // Stop the spinner the instant Esc is pressed so the user gets
      // immediate feedback, then abort the in-flight request. The
      // AgencyCancelledError propagates out and the catch below prints
      // "cancelled".
      stopActiveSpinner();
      // Esc is a recoverable interrupt: stop this turn's work and hand
      // control back, but keep the REPL session alive (vs a terminal
      // userKill from TS `cancel()`).
      replCtx.cancel("cancelled by user", makeAbortCause({ kind: "userInterrupt" }));
    });

    try {
      await logReplTurn(lineRun, line);
      reply = await callBridgeFn(lineRun, onSubmit, line);
    } catch (err: any) {
      stopActiveSpinner();
      // A pause or a restore unwinds the whole run. It is no error of this
      // turn.
      if (err instanceof RunControlSignal) {
        throw err;
      }
      const tokensAfter = readTokenSnapshot(lineRun.ctx);
      if (isAbortError(err)) {
        // User pressed Esc: the turn was cancelled, not a real failure.
        // The thread was already repaired in runPrompt; the abort
        // controller is reset in the `finally` below. Just print a
        // notice and reprompt.
        process.stdout.write(`${DIM}cancelled${COLOR_RESET}\n`);
      } else {
        const msg = err?.message ?? String(err);
        process.stdout.write(`Error: ${msg}\n`);
      }
      // Still print the footer so the user sees how long the turn ran
      // and whether tokens flowed (useful on both cancel and error).
      const stats = turnStats(turnStartMs, tokensBefore, tokensAfter);
      await printFooter(lineRun, status, useColor, stats);
      return;
    } finally {
      teardownCancelKey();
      // Reset the abort controller whenever this turn left it aborted —
      // covers both the cancelled-with-error path above AND the race
      // where Esc fired but the turn finished before hitting a
      // cancellation checkpoint. Without this, the next turn's first LLM
      // call would see an already-aborted signal and fail immediately.
      if (replCtx.aborted) replCtx.resetCancel();
    }
    stopActiveSpinner();
    if (reply === false) {
      stop();
      return;
    }
    const shown = replyOutput(reply);
    if (shown !== undefined) process.stdout.write(shown + "\n");
    const tokensAfter = readTokenSnapshot(lineRun.ctx);
    // Per-turn footer (WL2). Reads the same `status` callback the
    // TUI's status bar uses, plus our locally-tracked turn stats
    // (elapsed + tokens up/down), so a future "the agent stopped
    // mid-sentence" report can be diagnosed at a glance: `↓0`
    // means our render pipeline ate it, non-zero means the LLM
    // actually streamed nothing further.
    const stats = turnStats(turnStartMs, tokensBefore, tokensAfter);
    await printFooter(lineRun, status, useColor, stats);
  };
  try {
    // One round is one step, the read of the line included. A program that
    // restores a checkpoint taken inside a line starts the REPL again. The
    // rounds that had finished are skipped without reading anything, and
    // the round that paused runs again and takes the resubmitted line. A
    // round returns nothing, so the scope's frame does not grow with the
    // session. What the scope returns is passed on, because a stop between
    // two rounds (a debugger, a guard trip) comes back as interrupts.
    return await withResumableScope({ name: "repl" }, async (s) => {
      while (!s.halted) {
        await s.step(() => round(() => s.halt(undefined)));
      }
    });
  } finally {
    stopWatchingJobs();
    // Newest wrapper first: each restores the handler it wrapped.
    editorKey.teardown();
    teardownSlashTrigger();
    typedLine.teardown();
    restoreInput();
    restoreReplGlobals();
    // Persist whatever entries readline accumulated. `rl.history` is
    // newest-first and already contains the history we loaded at startup
    // PLUS everything added this session (including any `/paste` buffer we
    // recorded above) — so saving it preserves prior sessions instead of
    // overwriting the file with just this run's input. The `history` property
    // is undocumented-ish but stable across the Node versions we support, and
    // is the only way to read it back. Collapsed pastes are fine: their full
    // text rides along in `expansions` and is written as `{ preview, text }`.
    const accumulated = (rl as unknown as { history?: string[] }).history ?? [];
    saveHistory(historyFile, accumulated, historyMax, expansions);
    rl.close();
    await herdr.release();
  }
}

/** Run the `/paste` editor and return its buffer, or null when the user
 *  cancelled or entered nothing. The buffer is added to history here,
 *  replacing the `/paste` entry, because readline only saw the `/paste`
 *  keystrokes. A multi-line buffer goes in as a one-line preview, with the
 *  full text kept in `expansions`, so readline never recalls a multi-line
 *  line buffer. */
async function pastedBuffer(
  rl: readline.Interface,
  useColor: boolean,
  expansions: Record<string, string>,
): Promise<string | null> {
  const buffer = await readMultiline(rl, useColor);
  if (buffer === null || buffer.trim().length === 0) {
    return null;
  }
  const rlHistory = (rl as unknown as { history?: string[] }).history;
  if (rlHistory) {
    recordPasteEntry(rlHistory, buffer, expansions);
  }
  return buffer;
}

/** The line to run. When Ctrl+G submitted `line`, that is what the user
 *  saved in their editor, or "" when they saved nothing. Otherwise it is
 *  `line` unchanged. */
function lineOrEdited(
  rl: readline.Interface,
  editorKey: EditorKey,
  typedLine: TypedLine,
  line: string,
  expansions: Record<string, string>,
): string {
  const typed = editorKey.takeTyped();
  if (typed === null) {
    return line;
  }
  typedLine.notTyped();
  const saved = editInEditor(rl, typed);
  if (saved === null) {
    return "";
  }
  // readline recorded the typed text, not what the editor saved.
  const rlHistory = (rl as unknown as { history?: string[] }).history;
  if (rlHistory) {
    recordPasteEntry(rlHistory, saved, expansions, typed.trim());
  }
  return saved;
}

/** Promise-wrap `rl.question` + a one-shot `close` listener so a
 *  Ctrl+D / Ctrl+C while idle rejects (loop exit) instead of leaving
 *  the question pending forever. The prompt opens holding `prefill`,
 *  with the cursor at its end. */
function askLine(rl: readline.Interface, prompt: string, prefill: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    // Start from `prefill`, not from what the buffer holds. While a turn
    // was running, a nested prompt/menu (the policy approval autocomplete,
    // the slash palette) runs its own readline on the shared stdin, but the
    // outer `rl` stays attached too — so keystrokes that drove the menu
    // (e.g. arrow keys → history recall, filter text) can leave `rl.line`
    // holding junk. (`rl.question` renders the current `rl.line`; it does
    // not reset it.)
    const rlAny = rl as unknown as { line: string; cursor: number };
    rlAny.line = prefill;
    rlAny.cursor = 0;
    const onClose = () => reject(new Error("closed"));
    rl.once("close", onClose);
    rl.question(prompt, (answer) => {
      rl.off("close", onClose);
      resolve(answer);
    });
    // `rl.question` puts the cursor at the start; Ctrl+E moves it to the end.
    if (prefill !== "") rl.write(null, { ctrl: true, name: "e" });
  });
}

// ────────────────────────────────────────────────────────────────────
// `/paste` — multi-line input mode (modeled on Node's REPL `.editor`).
//
// Node `readline` is single-line: Enter always submits, and a pasted
// block's interior newlines each fire a `line` event, so a multi-line
// paste splits into several premature turns. `/paste` sidesteps this by
// hijacking readline's `_ttyWrite` for the duration of the entry:
// Enter inserts a newline into our own buffer, Ctrl+D submits, Ctrl+C /
// Esc cancels. Because Enter no longer submits while in this mode, a
// multi-line paste "just works" — its newlines land in the buffer like
// any other Enter, with no bracketed-paste machinery needed.
//
// v1 is intentionally append-only: backspace edits the current line but
// does not cross a newline back into an already-entered line (matches
// the "no cross-line cursor" non-goal). The pure buffer ops below are
// kept module-private and surfaced for tests via the `_internal` export
// at the end (the convention other stdlib-lib modules use), so the edge
// cases (paste with `\r\n`, backspace at line start) are unit-testable
// without committing them to the public `agency-lang/stdlib-lib` API.

export type PasteState = { lines: string[]; current: string };

const EMPTY_PASTE: PasteState = { lines: [], current: "" };

/** Apply one input character. `\n` / `\r` commit the current line and
 *  start a new one; anything else appends to the current line. */
function pasteChar(state: PasteState, ch: string): PasteState {
  if (ch === "\n" || ch === "\r") {
    return { lines: [...state.lines, state.current], current: "" };
  }
  return { lines: state.lines, current: state.current + ch };
}

/** Append a (possibly multi-line) chunk of text — e.g. a pasted block.
 *  Normalizes `\r\n` / `\r` to `\n` first so a pasted line ending lands
 *  as a single break rather than doubling up. */
function pasteText(state: PasteState, text: string): PasteState {
  let s = state;
  for (const ch of text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")) {
    s = pasteChar(s, ch);
  }
  return s;
}

/** Delete the last character of the current line. No-op at the start of
 *  a line (v1 does not merge back into the previous line). */
function pasteBackspace(state: PasteState): PasteState {
  if (state.current.length === 0) return state;
  return { lines: state.lines, current: state.current.slice(0, -1) };
}

/** Join the buffer into the final `\n`-separated string. */
function pasteJoin(state: PasteState): string {
  return [...state.lines, state.current].join("\n");
}

type PasteAction = "submit" | "cancel" | "newline" | "backspace" | { append: string } | null;

/** Map a readline keypress to a paste-mode action. Returns `null` for
 *  keys we ignore in this mode (arrows, function keys, other chords). */
function classifyPasteKey(
  s: unknown,
  key: { name?: string; ctrl?: boolean; meta?: boolean } | undefined,
): PasteAction {
  const name = key?.name;
  if (key?.ctrl && name === "d") return "submit";
  if ((key?.ctrl && name === "c") || name === "escape") return "cancel";
  if (name === "return" || name === "enter") return "newline";
  if (name === "backspace") return "backspace";
  if (typeof s === "string" && s.length > 0 && !key?.ctrl && !key?.meta) {
    return { append: s };
  }
  return null;
}

/** Drive an inline multi-line editor by hijacking `rl._ttyWrite`.
 *  Resolves with the joined buffer on Ctrl+D, or `null` on Ctrl+C /
 *  Esc. Restores the previous `_ttyWrite` (e.g. the slash-trigger
 *  wrapper) on exit. */
function readMultiline(rl: readline.Interface, useColor: boolean): Promise<string | null> {
  const out = process.stdout;
  const rlAny = rl as unknown as {
    _ttyWrite: (s: unknown, key: unknown) => void;
  };
  const dim = useColor ? DIM : "";
  const reset = useColor ? COLOR_RESET : "";
  const CONT = `${dim}… ${reset}`;
  let state: PasteState = EMPTY_PASTE;

  // We are usually entered straight after the `/` slash palette, which
  // runs `prompts.autocomplete` and leaves the TTY in *canonical* mode
  // (raw mode off) — and there is no `rl.question` between it and us to
  // re-assert raw. In canonical mode Ctrl+D is an EOF, not a keystroke:
  // it would close stdin instead of reaching our handler, leaving this
  // promise unsettled (the agent then dies with "unsettled top-level
  // await"). Force raw mode on for the duration so Ctrl+D is delivered
  // as a key. `rl.question` re-asserts raw on the next prompt, and
  // `rl.close()` restores the terminal on exit, so we leave it on.
  const stdin = process.stdin as NodeJS.ReadStream & {
    setRawMode?: (mode: boolean) => void;
  };
  if (stdin.isTTY && stdin.setRawMode) stdin.setRawMode(true);

  out.write(`${dim}── paste mode · Enter: newline · Ctrl+D: submit · Ctrl+C: cancel ──${reset}\n`);
  out.write(CONT);

  return new Promise<string | null>((resolve) => {
    const original = rlAny._ttyWrite;
    // Defense in depth: if the interface closes while we're editing
    // (e.g. a real stdin EOF), settle rather than hang forever.
    const onClose = (): void => finish(pasteJoin(state));
    const finish = (val: string | null): void => {
      rlAny._ttyWrite = original;
      rl.off("close", onClose);
      out.write("\n");
      resolve(val);
    };
    rl.once("close", onClose);
    rlAny._ttyWrite = (s: unknown, key: unknown): void => {
      const action = classifyPasteKey(
        s,
        key as { name?: string; ctrl?: boolean; meta?: boolean } | undefined,
      );
      if (action === "submit") return finish(pasteJoin(state));
      if (action === "cancel") return finish(null);
      if (action === "newline") {
        state = pasteChar(state, "\n");
        out.write(`\n${CONT}`);
        return;
      }
      if (action === "backspace") {
        if (state.current.length > 0) {
          state = pasteBackspace(state);
          out.write("\b \b");
        }
        return;
      }
      if (action && typeof action === "object") {
        // A pasted chunk can arrive as one event with embedded newlines;
        // normalize line endings so `\r\n` doesn't double-break (matches
        // `pasteText`), then echo char-by-char to keep screen + buffer
        // in sync.
        const normalized = action.append.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        for (const ch of normalized) {
          if (ch === "\n") {
            state = pasteChar(state, "\n");
            out.write(`\n${CONT}`);
          } else {
            state = pasteChar(state, ch);
            out.write(ch);
          }
        }
      }
    };
  });
}

/** Test-only surface for the `/paste` editor. Mirrors the `_internal`
 *  convention used by other stdlib-lib modules (e.g. `layout.ts`) so
 *  these helpers stay out of the supported `agency-lang/stdlib-lib` API
 *  while remaining unit-testable. Not for production use. */
export const _internal = {
  EMPTY_PASTE,
  pasteChar,
  pasteText,
  pasteBackspace,
  pasteJoin,
  classifyPasteKey,
  readMultiline,
  modelsUsedThisTurn,
  fmtModels,
  prettyModel,
  loadHistory,
  saveHistory,
  recordHistoryEntry,
  recordPasteEntry,
  repairSlashHistory,
  installSlashTrigger,
  askLine,
  summarizeMultiline,
  eraseRows,
  buildFrame,
  startSpinner,
  classifyInterruptKey,
  reduceInterrupt,
  INITIAL_INTERRUPT_STATE,
  optionRows,
  renderInterruptFooter,
  bodyIsTruncated,
  interruptBodyWidth,
  stickyInterruptPrompt,
  replyOutput,
};

/** True when the line the REPL is handling was typed and entered by hand
 *  at its prompt. False for pasted text, a `/paste` buffer, text from the
 *  editor, and outside a REPL. */
export function _lineWasTyped(): boolean {
  const wasTyped = (globalThis as any).__agencyLineWasTyped;
  return typeof wasTyped === "function" && wasTyped() === true;
}

export function _clearScreen(): void {
  // ANSI escape code to clear the screen and move the cursor to the top-left.
  //  process.stdout.write("\033[H\033[2J");
  process.stdout.write("\x1B[2J\x1B[H");
}

/** Clear `repl()` input history. Splits cleanly along the state boundary:
 *
 *  - The persisted *file* is cleared at `path`, which the caller supplies.
 *    Agency holds the path as a module global (`_historyFile`), so the file's
 *    identity lives in the execution model rather than in a TS closure. Works
 *    even with no active REPL; `saveHistory` no-ops on an empty path.
 *  - The *live* in-session recall (`rl.history`) is a Node object owned by the
 *    running readline, so that wipe goes through the `__agencyClearHistory`
 *    hook `_runLineRepl` installs. A no-op outside an interactive REPL. */
export function _clearHistory(path: string): void {
  saveHistory(path, [], 0);
  const fn = (globalThis as any).__agencyClearHistory;
  if (typeof fn === "function") fn();
}

export function _termWidth(): number {
  return process.stdout.columns || 80;
}

export function _interruptBodyWidth(): number {
  return interruptBodyWidth(_termWidth());
}
