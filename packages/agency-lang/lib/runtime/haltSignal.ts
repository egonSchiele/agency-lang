import { RunControlSignal } from "./errors.js";

/**
 * `HaltSignal` ends the statement that is running, after its runner has been
 * halted on interrupts. Two places throw it:
 *
 * - `__call` and `__callMethod`, when the function they called paused.
 * - `agency.interrupt()`, when nobody has answered its question yet.
 *
 * Here `confirmDelete` pauses, so the throw leaves the condition before the
 * `if` can look at its value:
 *
 *   if (ready && confirmDelete()) { ... }
 *
 * The runner catches it (`Runner.stoppable`) at the statement's edge. The
 * function then returns the interrupts to its own caller, as it does for any
 * halt, so the signal never leaves the function that threw it.
 *
 * It is a `RunControlSignal`, so every `catch` that lets a pause or a restore
 * through lets this through as well: `try`, the catch around a generated
 * function body, and the retry helper in docs/site/guide/ts-helpers.md.
 *
 * It has a module of its own so that `runner.ts`, which catches it, and the
 * modules that throw it do not import each other.
 */
export class HaltSignal extends RunControlSignal {
  constructor() {
    super("The statement stopped because a call in it paused on an interrupt");
    this.name = "HaltSignal";
  }
}
