import { createBuildSession } from "@/compiler/buildSession.js";
import { AgencyConfig } from "@/config/config.js";
import { color } from "@/utils/termcolors.js";
import chokidar from "chokidar";
import { execSync } from "child_process";
import * as fs from "fs";

function getGitIgnorePatterns(): string[] {
  try {
    // Use git to resolve all ignore rules (including nested .gitignore files)
    // This works from any subdirectory within the repo
    const output = execSync("git ls-files --others --ignored --exclude-standard --directory", {
      encoding: "utf-8",
    });
    return output
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => line.replace(/\/$/, "")); // strip trailing slashes from directories
  } catch {
    return [];
  }
}

export async function watchAndCompile(
  config: AgencyConfig,
  inputs: string[],
  options: { ts?: boolean; configDir?: string },
): Promise<() => Promise<void>> {
  // Set up watcher
  const debounceTimers: Record<string, ReturnType<typeof setTimeout>> = {};
  const DEBOUNCE_MS = 100;

  const gitIgnored = new Set(getGitIgnorePatterns());

  const watcher = chokidar.watch(inputs, {
    ignored: (filePath: string, stats?: fs.Stats) => {
      const basename = filePath.split("/").pop() ?? filePath;
      // Always skip .git directory
      if (basename === ".git") return true;
      // Skip git-ignored paths
      if (gitIgnored.has(filePath) || gitIgnored.has(basename)) return true;
      // For files, only watch .agency files
      if (stats?.isFile()) {
        return !filePath.endsWith(".agency");
      }
      return false;
    },
    ignoreInitial: true,
  });

  watcher.on("error", (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(color.red(`Watcher error: ${msg}`));
  });

  // A failed compile is printed, and the watcher keeps running. Each compile
  // gets a fresh session, because a session assumes the files do not change.
  const safeCompile = (target: string): boolean => {
    const compiled = createBuildSession().compile(config, {
      entries: [target],
      ts: options.ts,
      configDir: options.configDir,
    });
    if (!compiled.ok) {
      console.error(color.red(`Error compiling ${target}:`));
      console.error(compiled.errors.join("\n"));
    }
    return compiled.ok;
  };

  for (const input of inputs) {
    safeCompile(input);
  }

  const recompile = (filePath: string) => {
    // Debounce per file
    if (debounceTimers[filePath]) {
      clearTimeout(debounceTimers[filePath]);
    }
    debounceTimers[filePath] = setTimeout(() => {
      if (safeCompile(filePath)) {
        console.log(color.green(`Recompiled ${filePath}`));
      }
      delete debounceTimers[filePath];
    }, DEBOUNCE_MS);
  };

  watcher.on("change", recompile);
  watcher.on("add", recompile);

  console.log(color.cyan("Watching for changes..."));

  return async () => {
    for (const timer of Object.values(debounceTimers)) {
      clearTimeout(timer);
    }
    await watcher.close();
  };
}
