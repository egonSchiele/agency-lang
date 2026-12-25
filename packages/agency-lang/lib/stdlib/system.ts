import { PROTECTED_VARIABLES, SIGNING_KEY_VARIABLES } from "../constants.js";
import { abortableExec } from "./abortable.js";
import { getRuntimeContext } from "../runtime/asyncContext.js";
import { modelCallsAreRestricted, REFUSED_SET_ENV } from "../runtime/childModelCalls.js";
import { currentHost } from "../runtime/currentHost.js";
import { assertContained } from "./assertContained.js";
import { exitProcess } from "../runtime/exitProcess.js";
import type { RuntimeContext } from "../runtime/state/context.js";
import type { StateStack } from "../runtime/state/stateStack.js";
import type { ThreadStore } from "../runtime/state/threadStore.js";

export function _args(): string[] {
  return currentHost().system.args().slice(2);
}

export function _cwd(): string {
  return currentHost().system.cwd();
}

/** Whether `env` may give a program this variable. Asked before the
 *  interrupt, so nobody approves a read that then gives nothing. */
export function _mayReadEnv(name: string): boolean {
  return !SIGNING_KEY_VARIABLES.includes(name.toUpperCase());
}

// Through `host.env`, not `host.settings`: this hands any variable to the
// program, which is what the env capability can refuse.
export function _env(name: string): string | null {
  // Again: a resume can start after the check in `requestEnvRead`.
  return _mayReadEnv(name) ? currentHost().env.get(name) : null;
}

export async function _exit(code: number): Promise<void> {
  await exitProcess(code);
}

export function _isTTY(): boolean {
  return currentHost().terminal.isInteractive();
}

export function _readStdin(): Promise<string> {
  return currentHost().terminal.readAll();
}

/** Backs the check `setEnv` makes before it asks, so nobody approves a
 *  change that is then refused. Names are compared in upper case, because
 *  Windows treats `Home` and `HOME` as one variable. */
export function _checkMaySetEnv(name: string): void {
  if (modelCallsAreRestricted()) {
    throw new Error(REFUSED_SET_ENV);
  }
  if (PROTECTED_VARIABLES.includes(name.toUpperCase())) {
    throw new Error(
      `setEnv can't change ${name}, because it affects what this program is allowed to do. ` +
        "Set it before the program starts. To set it for one shell command, put it in the command.",
    );
  }
}

export function _setEnv(name: string, value: string): void {
  // Again: a resume can turn the limit on while the question is open.
  _checkMaySetEnv(name);
  if (name.length === 0) {
    throw new Error("setEnv: name must not be empty");
  }
  if (name.includes("=") || name.includes("\0")) {
    throw new Error(`setEnv: name must not contain '=' or NUL bytes (got ${JSON.stringify(name)})`);
  }
  if (value.includes("\0")) {
    throw new Error("setEnv: value must not contain NUL bytes");
  }
  currentHost().env.set(name, value);
}

/**
 * Open a URL in the user's default browser. macOS-only via the `open`
 * command; aborts the subprocess on Ctrl-C / race-loser / time-guard
 * abort.
 */
async function openUrlImpl(
  ctx: RuntimeContext<any>,
  stack: StateStack,
  url: string,
): Promise<void> {
  const platform = ctx.host.system.operatingSystem();
  const signal = ctx.getAbortSignal(stack);

  if (platform === "macos") {
    await abortableExec(ctx.host, "open", ["--", url], signal);
  } else {
    throw new Error(
      `openUrl is currently only supported on macOS (detected: ${platform}). ` +
        `Cross-platform support will be added in a future release.`,
    );
  }
}

/** Deprecated context-injected wrapper kept during the ALS migration;
 *  see `_openUrl`. */
export async function __internal_openUrl(
  ctx: RuntimeContext<any>,
  stack: StateStack,
  _threads: ThreadStore,
  url: string,
): Promise<void> {
  return openUrlImpl(ctx, stack, url);
}

/** ALS-reading replacement for `__internal_openUrl`. */
export async function _openUrl(url: string): Promise<void> {
  const { ctx, stack } = getRuntimeContext();
  return openUrlImpl(ctx, stack, url);
}

/**
 * Take a screenshot. macOS uses `screencapture`, Linux uses `import`.
 * The subprocess is killed on Ctrl-C / race-loser / time-guard abort so
 * an interactive-region capture (which can sit waiting for the user)
 * doesn't outlive the agent.
 */
async function screenshotImpl(
  ctx: RuntimeContext<any>,
  stack: StateStack,
  filepath: string,
  x: number,
  y: number,
  width: number,
  height: number,
  allowedPaths?: string[],
): Promise<void> {
  const platform = ctx.host.system.operatingSystem();
  // A whole path the interrupt named: the final name is never followed.
  const { files } = ctx.host;
  await assertContained(ctx.host, filepath, allowedPaths ?? []);
  const located = await files.fixedPath(filepath);
  const resolvedPath = await files.resolvePath(located.root, located.target);
  const hasRegion = x >= 0 && y >= 0 && width >= 0 && height >= 0;
  const signal = ctx.getAbortSignal(stack);

  if (platform === "macos") {
    if (hasRegion) {
      await abortableExec(
        ctx.host,
        "screencapture",
        ["-R", `${x},${y},${width},${height}`, resolvedPath],
        signal,
      );
    } else {
      await abortableExec(ctx.host, "screencapture", ["-x", resolvedPath], signal);
    }
  } else if (platform === "linux") {
    if (hasRegion) {
      await abortableExec(
        ctx.host,
        "import",
        ["-crop", `${width}x${height}+${x}+${y}`, "-window", "root", resolvedPath],
        signal,
      );
    } else {
      await abortableExec(ctx.host, "import", ["-window", "root", resolvedPath], signal);
    }
  } else {
    console.error(
      `screenshot is not supported on platform: ${platform}. ` +
        `Supported platforms: macOS, Linux.`,
    );
  }
}

/** Deprecated; see `_screenshot`. */
export async function __internal_screenshot(
  ctx: RuntimeContext<any>,
  stack: StateStack,
  _threads: ThreadStore,
  filepath: string,
  x: number,
  y: number,
  width: number,
  height: number,
): Promise<void> {
  return screenshotImpl(ctx, stack, filepath, x, y, width, height);
}

/** ALS-reading replacement for `__internal_screenshot`. */
export async function _screenshot(
  filepath: string,
  x: number,
  y: number,
  width: number,
  height: number,
  allowedPaths?: string[],
): Promise<void> {
  const { ctx, stack } = getRuntimeContext();
  return screenshotImpl(ctx, stack, filepath, x, y, width, height, allowedPaths);
}

export function _setTitle(title: string): void {
  currentHost().system.setTitle(title);
}

/** The policy scope for std::openUrl: the hostname, so "always approve
 *  when" covers one site. A URL with no hostname (`mailto:`, `file:`) and
 *  a string that is not a URL both return the whole string, so each pins
 *  only itself; a shared "" would let one approval cover them all. */
export function _urlHost(url: string): string {
  const hostname = URL.canParse(url) ? new URL(url).hostname : "";
  return hostname === "" ? url : hostname;
}
