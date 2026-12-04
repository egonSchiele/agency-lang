import { sourcePathForModuleId } from "@/config/moduleId.js";
import { SourceMap } from "@/backends/sourceMap.js";
import {
  Checkpoint,
  frameName,
  type SourceLocationOpts,
  type ThreadMessages,
  type BranchSummary,
  type GuardSummary,
  type LoopState,
  type ThreadSummary,
} from "../runtime/state/checkpointStore.js";
import type { BusyEntry, DebugStopData, StopLocation } from "../runtime/debugger.js";
import { withSince, type BusyShown } from "./busy.js";
import { statementStepPath } from "../runtime/promptRunner.js";
import { GlobalStore } from "../runtime/state/globalStore.js";
import type { LoopStopKind } from "../runtime/state/sourceLocation.js";
import type { PendingPreview, StopView } from "./edits/rows.js";
import { previewOf } from "./edits/pending.js";
import { defaultHost } from "#default-host";
import type { StateJSON } from "../runtime/state/stateStack.js";
import { checkpointSchema } from "../runtime/state/schemas.js";
import { nativeTypeReplacer } from "../runtime/revivers/index.js";
import { getStdlibDir } from "../importPaths.js";
import { color } from "@/utils/termcolors.js";
import { uniq } from "@/utils.js";
import fs from "fs";
import path from "path";

export type ValWithOverride = {
  key: string;
  value: unknown;
  override?: unknown;
};

/** A value as a checkpoint on the wire writes it, for comparing a live
 *  value with its copy in a preview. Wrapped in an object first: the
 *  replacer tells a Date from its string by looking at the parent. */
function asWire(value: unknown): string {
  return JSON.stringify({ value }, nativeTypeReplacer);
}

export class UIState {
  private activityLog: string[];
  private pending: PendingPreview;
  private mode: "stepping" | "running";
  /** The stop's checkpoint as the driver sent it. */
  private base?: Checkpoint;
  /** What the panes draw: the base with the pending edits applied, or
   *  the base when there are none or the preview is refused. */
  private checkpoint?: Checkpoint;
  /** Where the program is stopped: the stop's location when the driver
   *  gave one, else the checkpoint's own. Names the frame whose locals
   *  are shown and the source line that is highlighted. */
  private location?: SourceLocationOpts;
  /** The stop's own location, kept while a branch is being viewed. */
  private stopLocation?: SourceLocationOpts;
  /** The stop record the driver passed, when the stop is a debug stop. */
  private stop?: DebugStopData;
  /** The module whose globals the globals pane shows: the viewed
   *  frame's. The source pane shows `location.moduleId`, the stop's. */
  private globalsModuleId?: string;
  private sourceMap?: SourceMap;
  private currentLine?: number;
  private args: ValWithOverride[] = [];
  private locals: ValWithOverride[] = [];
  private globals: ValWithOverride[] = [];
  private stdoutContent: string[] = [];
  private sourceMapCache: Record<string, SourceMap> = {};
  /** A file of the program being shown, when the caller named one. */
  private program?: string;
  /** What the program is waiting on, as the run last reported it, each
   *  with the time this UI first saw it. */
  private busy: BusyShown[] = [];

  constructor() {
    this.activityLog = [];
    this.pending = { edits: [], applied: [] };
    this.mode = "stepping";
    this.checkpoint = undefined;
    this.args = [];
    this.locals = [];
    this.globals = [];
  }

  static fromCheckpoint(checkpoint: Checkpoint | undefined): UIState {
    const uiState = new UIState();
    uiState.setCheckpoint(checkpoint);
    return uiState;
  }

  /** Tell the UI which program it shows: any file of it, source or
   *  compiled. A module id is a path from the program's module root, so
   *  this is what lets the UI find a module's files from any folder. */
  setProgram(program: string): void {
    this.program = path.resolve(program);
  }

  /**
   * Resolve a moduleId (e.g., "stdlib/index.agency") to an actual file path,
   * trying the given extensions. Handles stdlib modules that live inside
   * node_modules/agency-lang/stdlib/ when running from an external project.
   */
  resolveModulePath(moduleId: string, extensions: string[]): string | null {
    // The id is a path from the program's module root.
    if (this.program !== undefined) {
      const underRoot = sourcePathForModuleId(moduleId, this.program);
      for (const ext of extensions) {
        const candidate = underRoot.replace(/\.agency$/, ext);
        if (fs.existsSync(candidate)) return candidate;
      }
    }

    // Then the id against the current folder: a module with another root,
    // such as a stdlib file seen from the agency-lang repo.
    for (const ext of extensions) {
      const candidate = moduleId.replace(/\.agency$/, ext);
      if (fs.existsSync(candidate)) return candidate;
    }

    // If the moduleId refers to a stdlib file, resolve against the actual
    // stdlib directory (handles npm-installed packages where stdlib lives
    // in node_modules/agency-lang/stdlib/)
    const stdlibMatch = moduleId.match(/(?:^|[/\\])stdlib[/\\](.+)$/);
    if (stdlibMatch) {
      const stdlibRelativePath = stdlibMatch[1];
      for (const ext of extensions) {
        const candidate = path.join(getStdlibDir(), stdlibRelativePath).replace(/\.agency$/, ext);
        if (fs.existsSync(candidate)) return candidate;
      }
    }

    return null;
  }

  private agencyToJsFile(agencyFile: string): string | null {
    return this.resolveModulePath(agencyFile, [".js", ".ts"]);
  }

  /** Show `checkpoint`, at `stop` when the driver has a stop record, else
   *  at the checkpoint's own location. `interruptId` is the user interrupt
   *  the checkpoint was taken for, when there is one: an interrupt raised
   *  inside a tool, a fork, or a parallel arm is stamped on the shared
   *  checkpoint at the join, whose location has no branch path, so the
   *  branch is found by the interrupt's id. */
  async setCheckpoint(
    checkpoint: Checkpoint | undefined,
    stop?: DebugStopData,
    interruptId?: string,
  ) {
    const cp = Checkpoint.fromJSON(checkpoint);
    if (!cp) {
      this.log("Invalid checkpoint provided, cannot set checkpoint");
      return;
    }
    this.base = cp;
    // The stop first: the preview places a frameless edit at it.
    this.stop = stop;
    this.checkpoint = this.previewed(cp);
    // A checkpoint stamped by the tool loop, at one of its own stops or
    // on an interrupt it carried out of a request or a tool, is located
    // under the `llm()` statement: its step path is the statement's
    // path, a slash, and the loop's key. The source pane shows the
    // statement. At the loop's own stops the frame is the caller's.
    const location = stop ?? cp.location;
    // A user interrupt raised inside a tool, a fork, or a parallel arm is
    // stamped on the shared checkpoint at the join, whose location has no
    // branch path; the branch is found by the interrupt's id.
    const branchPath =
      location.branchPath ??
      (interruptId === undefined ? undefined : cp.branchPathOf(interruptId)) ??
      [];
    this.stopLocation = { ...location, branchPath, stepPath: statementStepPath(location.stepPath) };
    this.location = this.stopLocation;
    if (!this.showFrame(this.stopLocation, location.moduleId)) return;
    await this.setSourceMap();
  }

  /** Fill the args and locals panes from the frame at `location`, and
   *  the globals pane from `moduleId`'s globals as that frame's stack
   *  sees them. False when the checkpoint has no such frame. The
   *  checkpoint is the preview; a value the pending edits changed is
   *  marked by comparing it with the same place in the stop's own
   *  checkpoint, so only the frame an edit named shows it, whatever
   *  the edit called the frame. */
  private showFrame(
    location: { branchPath?: string[]; loopStop?: LoopStopKind },
    moduleId: string,
  ): boolean {
    const cp = this.checkpoint!;
    const frame = cp.shownFrame(location);
    if (!frame) {
      this.log("No current frame available in checkpoint");
      return false;
    }
    const base = this.base === cp ? undefined : this.base;
    const baseFrame = base?.shownFrame(location);
    const branchPath = location.branchPath ?? [];
    this.args = [];
    this.locals = [];
    this.globals = [];
    this.globalsModuleId = moduleId;
    this.setWithOverrides(frame.args, this.args, baseFrame?.args);
    this.setWithOverrides(frame.locals, this.locals, baseFrame?.locals);
    const globalsForModule = cp.globalsAt(branchPath).store?.[moduleId] ?? null;
    if (globalsForModule) {
      const baseGlobals = base?.globalsAt(branchPath).store?.[moduleId];
      this.setWithOverrides(globalsForModule, this.globals, baseGlobals);
    }
    return true;
  }

  /** Look at a branch's stack: the locals and globals panes show its
   *  last frame, and the source pane keeps the stop's line and module.
   *  An empty path returns to the stop. */
  viewBranch(path: string[]): void {
    if (!this.checkpoint || !this.stopLocation) return;
    if (path.length === 0) {
      this.location = this.stopLocation;
      this.showFrame(this.stopLocation, this.stopLocation.moduleId);
      return;
    }
    const frame = this.checkpoint.frameAt(path);
    if (!frame) {
      this.log(`No branch at ${path.join("/")}`);
      return;
    }
    this.location = { ...this.stopLocation, branchPath: path, loopStop: undefined };
    this.showFrame(this.location, frame.moduleId ?? this.stopLocation.moduleId);
  }

  /** The value of a variable as the panes show it: an argument or a
   *  local of the viewed frame, else a global of the viewed module. */
  lookupVariable(name: string): unknown {
    const entry = [...this.args, ...this.locals, ...this.globals].find((e) => e.key === name);
    return entry?.value;
  }

  /** Every branch in the checkpoint; see `Checkpoint.listBranches`. */
  listBranches(): BranchSummary[] {
    return this.checkpoint?.listBranches() ?? [];
  }

  /** The guards the stopped code runs under, outermost first. */
  listGuards(): GuardSummary[] {
    return this.checkpoint?.listGuards(this.location?.branchPath ?? []) ?? [];
  }

  /** The tool loop the stopped code is in, or null. The loop counts a
   *  round when its request returns, so at the loop's own stop before a
   *  request the stop's label, `round N`, is the round the person sees. */
  loopState(): LoopState | null {
    const branchPath = this.location?.branchPath ?? [];
    const state = this.checkpoint?.loopState(branchPath) ?? null;
    if (!state) return null;
    const atStop = branchPath.join("/") === (this.stop?.branchPath ?? []).join("/");
    const labelled =
      this.stop?.loopStop === "round" ? this.stop.label?.match(/^round (\d+)$/) : null;
    if (atStop && labelled) return { ...state, round: Number(labelled[1]) };
    return state;
  }

  /** One entry per variable of `obj`, the preview's values. With
   *  `before`, the same place in the stop's own checkpoint, an entry
   *  whose value differs carries the preview's as its override and the
   *  stop's as its value, so the pane highlights it; one that is the
   *  same shows the stop's own value. The two are compared as the wire
   *  writes them: the preview holds a Date as a tagged object, the
   *  stop's checkpoint in this process may hold the Date itself. */
  setWithOverrides(
    obj: Record<string, unknown>,
    array: ValWithOverride[],
    before?: Record<string, unknown>,
  ) {
    for (const key in obj) {
      if (this.isInternalVar(key)) {
        continue;
      }
      const changed = before !== undefined && asWire(before[key]) !== asWire(obj[key]);
      array.push({
        key,
        value: before !== undefined ? before[key] : obj[key],
        override: changed ? obj[key] : undefined,
      });
    }
  }

  log(message: string) {
    this.activityLog.push(message);
  }

  async setSourceMap() {
    if (!this.checkpoint || !this.location) {
      this.log("No checkpoint set, cannot determine source map");
      return;
    }
    const location = this.location;
    const moduleId = location.moduleId;

    if (!(await this.loadSourceMap(moduleId))) {
      return;
    }
    this.sourceMap = this.sourceMapCache[moduleId];
    // Look up source location from the source map
    const scopeKey = `${location.moduleId}:${location.scopeName}`;
    const scopeMap = this.sourceMap?.[scopeKey];
    if (!scopeMap) {
      this.log(`No source map entry found for scope ${scopeKey}, stepPath: ${location.stepPath}`);
      return;
    }
    if (!scopeMap[location.stepPath]) {
      this.log(
        `No source map entry found for step path ${location.stepPath}, scopeKey: ${scopeKey}`,
      );
      return;
    }
    // we actually want to highlight the next line (i.e. the line we're about to execute)
    this.currentLine = scopeMap[location.stepPath].line + 1;
  }

  setMode(mode: "stepping" | "running") {
    this.mode = mode;
  }

  /** Replace the queued edits with the driver's copy, and redraw the
   *  panes from the checkpoint as it will be once they apply. */
  setPending(preview: PendingPreview) {
    this.pending = { edits: [...preview.edits], applied: [...preview.applied] };
    if (!this.base || !this.location) return;
    this.checkpoint = this.previewed(this.base);
    this.showFrame(this.location, this.location.moduleId);
  }

  /** `base` with the pending edits applied; `base` itself when none are
   *  pending or the patch is refused (the driver has already said why). */
  private previewed(base: Checkpoint): Checkpoint {
    if (this.pending.edits.length === 0) return base;
    const at =
      this.stop === undefined
        ? undefined
        : { branchPath: this.stop.branchPath, loopStop: this.stop.loopStop };
    const preview = previewOf(base, this.pending.edits, defaultHost().settings, at);
    return "refused" in preview ? base : preview.checkpoint;
  }

  /** What the panes draw from, for the edit tables: the stop's
   *  checkpoint, where the stop is, where the person is looking, and
   *  the pending edits. Null before a stop. */
  getStopView(): StopView | null {
    if (!this.checkpoint || !this.stopLocation || !this.location) return null;
    return {
      checkpoint: this.checkpoint,
      stop: {
        branchPath: this.stopLocation.branchPath ?? [],
        loopStop: this.stopLocation.loopStop,
      },
      viewed: { branchPath: this.location.branchPath ?? [], loopStop: this.location.loopStop },
      moduleId: this.getGlobalsModuleId(),
      pending: this.pending,
    };
  }

  getPending(): PendingPreview {
    return this.pending;
  }

  /** Replace the list of open waits with the run's latest, keeping the
   *  time each one was first seen (`withSince`). */
  setBusy(entries: BusyEntry[], now: number = Date.now()) {
    this.busy = withSince(this.busy, entries, now);
  }

  /** The open waits, the one that began last at the end. */
  getBusy(): BusyShown[] {
    return this.busy;
  }

  /** The source line of a stop's or a wait's location, from the source
   *  map of its module when that map has been loaded (`loadSourceMap`);
   *  undefined when it has not, or has no entry for the step. */
  lineFor(location: StopLocation): number | undefined {
    const scopeMap =
      this.sourceMapCache[location.moduleId]?.[`${location.moduleId}:${location.scopeName}`];
    const entry = scopeMap?.[statementStepPath(location.stepPath)];
    // The line the map records is the one before the statement runs.
    return entry === undefined ? undefined : entry.line + 1;
  }

  /** Whether the module's source map is loaded. */
  hasSourceMap(moduleId: string): boolean {
    return this.sourceMapCache[moduleId] !== undefined;
  }

  /** Load `moduleId`'s source map into the cache from its compiled
   *  module; false, with a line in the log, when it cannot be. */
  async loadSourceMap(moduleId: string): Promise<boolean> {
    if (this.sourceMapCache[moduleId]) {
      return true;
    }
    const jsFile = this.agencyToJsFile(moduleId);
    if (!jsFile) {
      this.log(`Could not find compiled JS file for module ${moduleId}`);
      return false;
    }
    // Dynamically import the compiled module. Attached, this runs in the
    // debugger's process, where the program's dependencies may not load;
    // a failure costs the source pane its line, not the debugger.
    const absOutput = path.resolve(jsFile);
    let mod: { __sourceMap?: SourceMap } | undefined;
    try {
      // eslint-disable-next-line no-restricted-syntax -- compiled module path is only known at runtime
      mod = await import(absOutput);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`Could not load module ${absOutput} for its source map: ${message}`);
      return false;
    }
    if (!mod) {
      this.log(`Could not import module ${absOutput} for checkpoint`);
      return false;
    }
    if (!mod.__sourceMap) {
      this.log(`No source map found in module ${absOutput}`);
      return false;
    }
    this.sourceMapCache[moduleId] = mod.__sourceMap;
    return true;
  }

  /** The threads the stopped code sees, the active one marked. */
  listThreads(): ThreadSummary[] {
    if (!this.checkpoint) return [];
    return this.checkpoint.listThreads(this.location?.branchPath ?? []);
  }

  /** The messages of `threadId`, or of the active thread when none is
   *  named. */
  /** The thread's messages as the panes show them, with the ones a
   *  pending edit added marked: those past the end of the stop's own
   *  list, and the queued ones past the end of its queue. */
  getThreadMessages(threadId?: string): ThreadMessages | null {
    const shown = this.threadMessagesOf(this.checkpoint, threadId);
    if (!shown || !this.base || this.checkpoint === this.base) return shown;
    const before = this.threadMessagesOf(this.base, threadId);
    const was = before?.messages.length ?? 0;
    const wasQueued = before?.queued.length ?? 0;
    return {
      ...shown,
      messages: shown.messages.map((m, index) => (index >= was ? { ...m, pending: true } : m)),
      queued: shown.queued.map((m, index) => (index >= wasQueued ? { ...m, pending: true } : m)),
    };
  }

  private threadMessagesOf(
    checkpoint: Checkpoint | undefined,
    threadId: string | undefined,
  ): ThreadMessages | null {
    if (!checkpoint) return null;
    return checkpoint.getThreadMessages(threadId, this.location?.branchPath ?? []);
  }

  /** The module the source pane shows: the stop's, or, before any stop
   *  while the program runs, the one it is waiting in. */
  getModuleId() {
    return this.location?.moduleId || this.busy.at(-1)?.entry.location.moduleId || "unknown module";
  }

  /** The module the globals pane shows: the viewed frame's, which after
   *  `b` can differ from the source pane's. */
  getGlobalsModuleId() {
    return this.globalsModuleId ?? this.getModuleId();
  }

  /** Where the program is stopped, as the panes show it. */
  getLocation(): SourceLocationOpts | undefined {
    return this.location;
  }

  /** The stop's line, or -1 before a stop or when the map has no entry
   *  for it; `setSourceMap` logs the reason once, so a redraw does not. */
  getCurrentLine() {
    return this.currentLine || -1;
  }

  getArgs() {
    return this.filterDupeVals(this.args);
  }

  getLocals() {
    return this.filterDupeVals(this.locals);
  }

  getGlobals() {
    return this.filterDupeVals(this.globals);
  }

  /** The call stack, read from the checkpoint's frames: one entry per
   *  frame from the root stack down to the stack the program is stopped
   *  on, the stopped frame last. The tool loop's own frame is shown as
   *  `llm()`, and the compiler-named frame of a fork or parallel arm or
   *  a block argument as `block`. Only Agency code and the TypeScript
   *  that claims a resumable scope have frames; other TypeScript
   *  functions do not appear. */
  getCallStack(): { functionName: string; moduleId: string }[] {
    if (!this.checkpoint) return [];
    return this.checkpoint.framesAlong(this.location?.branchPath ?? []).map((frame) => ({
      functionName: frameName(frame.scopeName),
      moduleId: frame.moduleId ?? "",
    }));
  }

  getActivityLog() {
    return this.activityLog;
  }

  stepping() {
    this.mode = "stepping";
  }

  addToStdout(text: string) {
    this.stdoutContent.push(text);
  }

  getStdout() {
    return this.stdoutContent;
  }

  getTokenStats(): { totalTokens: number; totalCost: number } {
    if (!this.checkpoint?.globals) return { totalTokens: 0, totalCost: 0 };
    return GlobalStore.tokenStatsFromJSON(this.checkpoint.globals);
  }

  toJSON() {
    return {
      activityLog: this.activityLog,
      pending: this.pending,
      mode: this.mode,
      checkpoint: this.checkpoint ? this.checkpoint.toJSON() : undefined,
      args: this.args,
      locals: this.locals,
      globals: this.globals,
      stdoutContent: this.stdoutContent,
    };
  }

  static fromJSON(json: any): UIState {
    const uiState = new UIState();
    uiState.activityLog = json.activityLog;
    uiState.pending = json.pending ?? { edits: [], applied: [] };
    uiState.mode = json.mode;
    const cp = json.checkpoint ? Checkpoint.fromJSON(json.checkpoint) : null;
    if (!cp) {
      uiState.log("Invalid checkpoint provided, cannot set checkpoint");
    }
    uiState.checkpoint = cp || undefined;
    uiState.args = json.args;
    uiState.locals = json.locals;
    uiState.globals = json.globals;
    uiState.stdoutContent = json.stdoutContent;
    return uiState;
  }

  clone(): UIState {
    const copy = UIState.fromJSON(this.toJSON());
    // What the program is waiting on is the run's, not the checkpoint's,
    // and an overlay drawn from a copy shows it too.
    copy.busy = this.busy;
    copy.sourceMapCache = this.sourceMapCache;
    // Which program this is does not come from the checkpoint either.
    copy.program = this.program;
    return copy;
  }

  private isInternalVar(key: string): boolean {
    return key.startsWith("__");
  }

  private filterDupeVals(vals: ValWithOverride[]): ValWithOverride[] {
    const seenKeys = new Set<string>();
    const result: ValWithOverride[] = [];
    for (const val of vals) {
      if (!seenKeys.has(val.key)) {
        seenKeys.add(val.key);
        result.push(val);
      }
    }
    return result;
  }
}
