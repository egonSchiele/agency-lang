import { aggregateGrades } from "./aggregate.js";
import type { Grade, GraderInput, GraderOptions, Test } from "./types.js";

/**
 * Base class for graders. Authors implement the single-shot `_run`; the base
 * handles k-sample repetition + aggregation, gating policy, and input scoping.
 */
const SINGLE_TRIAL = 1;

export abstract class BaseGrader {
  constructor(protected readonly options: GraderOptions = {}) {}

  /** Who this grader is, by revision, for the score rows it writes: a module
   *  grader is `<path>@<sha256 of the file>` (set by loadGradingModule), so
   *  editing the module in place is a new annotator; the bundled goal judge is
   *  `goal-judge@<version>` (a test pins the version to the prompt's hash);
   *  a custom judge file is `<path>@<sha256 of the file>`; anything else constructed in
   *  process is `inline:<name>`. */
  annotator(): { kind: "grader" | "judge"; id: string } {
    if (this.revision !== undefined) return { kind: "grader", id: this.revision };
    return { kind: "grader", id: `inline:${this.name()}` };
  }

  /** @internal Set by loadGradingModule on every grader a module exports. */
  revision?: string;

  /** Files this grader reads from disk at grade time, as the paths were
   *  declared (relative ones are cwd-relative). A run directory snapshots
   *  them next to the grading bundle so a copied run still grades;
   *  `rebindExternalFile` is called with the declared path and the copy's
   *  absolute path. Default: none. */
  externalFiles(): string[] {
    return [];
  }
  rebindExternalFile(_from: string, _to: string): void {}

  /** Subclasses set a default; `options.name` overrides it. */
  protected abstract readonly defaultName: string;
  name(): string {
    return this.options.name ?? this.defaultName;
  }

  /** One-line human description for the startup echo. Default: the grader name. */
  describe(): string {
    return this.name();
  }

  /** Pre-flight check against an input before the run. Default: nothing to check.
   *  Match-based graders override this to fail fast on an unresolved matchOn. */
  validateInput(_input: Test): void {
    /* no-op */
  }

  /** Single-shot grade. Declarative: no sampling, no aggregation. */
  protected abstract _run(input: GraderInput): Promise<Grade>;

  mustPass(): boolean {
    return this.options.mustPass ?? false;
  }

  weight(): number {
    return this.options.weight ?? 1;
  }

  /** True for a grader that works in the run's workdir and would collide
   *  with another doing the same, such as two builds in one tree. Grading
   *  runs these one at a time (see `gradeInput` in gradeRun.ts). */
  needsWorkdirToItself(): boolean {
    return this.options.needsWorkdirToItself ?? false;
  }

  /** True for a grader that reads what only the agent's own statelog records
   *  (see `GraderOptions.needsAgentStatelog`). */
  needsAgentStatelog(): boolean {
    return this.options.needsAgentStatelog ?? false;
  }

  /** Orchestration: run `_run` k times, aggregate by score kind. */
  async run(input: GraderInput): Promise<Grade> {
    const samples = this.options.samples ?? 1;
    if (!Number.isInteger(samples) || samples < 1) {
      throw new Error(`${this.name()}: samples must be a positive integer, got ${samples}`);
    }
    const trials = await Promise.all(Array.from({ length: samples }, () => this._run(input)));
    // Aggregating one trial would drop everything but its score and feedback.
    if (trials.length === SINGLE_TRIAL) {
      return trials[0];
    }
    return aggregateGrades(trials, this.options.aggregate ?? "all");
  }

  /** A gate that returns a score needs a bar to clear. Without one, a
   *  scalar 0 would pass. `passes()` refuses once the grade is in hand;
   *  a grader that knows its score kind up front overrides `validateInput`
   *  to refuse before any work is done. */
  protected missingThreshold(): boolean {
    return this.mustPass() && this.options.threshold === undefined;
  }

  passes(grade: Grade): boolean {
    if (grade.score.kind === "binary") return grade.score.pass;
    if (this.missingThreshold()) {
      throw new Error(
        `${this.name()}: must-pass grader returned a score but has no threshold; set threshold in its options`,
      );
    }
    return grade.score.value >= (this.options.threshold ?? 0);
  }
}
