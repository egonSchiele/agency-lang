// The browser's side of "#platform"; platform.node.ts says what the entry
// is for. A browser loads no modules from disk and runs no local model, so
// each hook here either does nothing or refuses.

import type { CoverageCollector } from "./coverageCollector.js";
import type { ChildSessions, ProviderLoadingContext } from "./platform.js";
import type { RegisterAttachArgs } from "./platform.js";

export async function loadConfiguredProviders(execCtx: ProviderLoadingContext): Promise<void> {
  const configured = execCtx.providerModules ?? [];
  if (configured.length > 0) {
    throw new Error(
      `Provider modules load from disk, which a browser cannot do: ${configured.join(", ")}. Remove providerModules from the configuration for a browser build.`,
    );
  }
  if (execCtx.smoltalkDefaults?.provider === "llama-cpp") {
    throw new Error("The llama-cpp provider runs a local model, which a browser cannot do.");
  }
}

/** Coverage is tooling for the test runner, which runs on Node. */
export function newCoverageCollector(): CoverageCollector | null {
  return null;
}

export function openLineSink(filePath: string): (line: string) => void {
  throw new Error(`A log file (${filePath}) cannot be written in a browser.`);
}

export async function resolveLocalEmbeddingModel(provider: string, model: string): Promise<string> {
  throw new Error(`A local model (${provider}: ${model}) cannot run in a browser.`);
}

/** A browser has no signal to ask with and no socket to open, so a
 *  program in a page is not attachable. */
export function registerAttach(_args: RegisterAttachArgs): void {}

/** A page starts no child process, so there is none to wait for. */
export function stoppedChildrenGone(): Promise<void> {
  return Promise.resolve();
}

/** A page is not started from a command line, so it has no seed. */
export function takeSeedMessages(): unknown | null {
  return null;
}

/** None: the functions are in ipc.ts, which a browser bundle leaves out.
 *  A program in a page asks a connected agent for no scope, so its calls
 *  are answered as they were before scopes. */
export function childSessions(): ChildSessions | null {
  return null;
}
