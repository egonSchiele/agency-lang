#!/usr/bin/env node
import {
  downloadModel,
  isInstalled,
  loadLockfile,
  missingFiles,
  resolveModelPath,
  resolveModelsDir,
  sha256OfFile,
  totalSize,
  vadFile,
  whisperFile,
  ModelManagerError,
} from "./modelManager.js";
import type { ModelName } from "./types.js";
import * as fs from "node:fs/promises";
import { spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { findPackageRoot } from "./packageRoot.js";
import {
  buildOutputPath,
  currentAddonTarget,
  packageVersion,
  resolveAddonPath,
} from "./addonPaths.js";

async function cmdBuild() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const pkgRoot = findPackageRoot(here);
  console.log(`Building native addon in ${pkgRoot} ...`);
  console.log(
    "This compiles vendored whisper.cpp + ggml from source. Expect 30-90 seconds.",
  );
  console.log(
    "Requires: cmake >= 3.18, a C++17 compiler. (ffmpeg is needed at runtime, for most audio files, not at build time.)",
  );

  // We deliberately spawn the locally-installed cmake-js binary rather than
  // invoking node's require system, so the user sees real cmake output and
  // we don't accidentally execute vendored C++ via a hidden code path.
  const cmakeJs = path.join(pkgRoot, "node_modules", ".bin", "cmake-js");
  if (!existsSync(cmakeJs)) {
    console.error(`cmake-js not found at ${cmakeJs}.`);
    console.error(
      `Run \`npm install\` (or \`pnpm install\`) inside ${pkgRoot} first.`,
    );
    process.exit(5);
  }

  await new Promise<void>((resolve, reject) => {
    const child = spawn(cmakeJs, ["compile", "--runtime=node"], {
      cwd: pkgRoot,
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`cmake-js exited with code ${code}`));
    });
  });

  const builtPath = buildOutputPath(pkgRoot);
  if (!existsSync(builtPath)) {
    console.error(`Build reported success but addon not found at ${builtPath}.`);
    process.exit(6);
  }
  // Keep a copy outside node_modules so a reinstall does not cost a rebuild.
  // Written beside its final name and renamed into place, so a build that
  // is interrupted mid-copy leaves no half-written file for loadAddon to find.
  const durablePath = resolveAddonPath(currentAddonTarget(packageVersion(pkgRoot)));
  const partialPath = `${durablePath}.${process.pid}.partial`;
  await fs.mkdir(path.dirname(durablePath), { recursive: true });
  await fs.copyFile(builtPath, partialPath);
  await fs.rename(partialPath, durablePath);
  console.log(`Built: ${builtPath}`);
  console.log(`Installed: ${durablePath}`);
}

// Also fetches the VAD model that transcribe() uses by default, so a pull
// leaves nothing to download at first use.
async function cmdPull(name: string) {
  const model = name as ModelName;
  const dir = resolveModelsDir(null);
  const missing = missingFiles(model, true, dir);
  if (missing.length > 0) {
    console.log(`Downloading ${model} (~${Math.round(totalSize(missing) / 1e6)} MB) ...`);
    await downloadModel(model, dir);
  }
  console.log(`Installed: ${whisperFile(model, dir).path}`);
  console.log(`Installed: ${vadFile(dir).path}`);
}

async function cmdList() {
  const dir = resolveModelsDir(null);
  const lock = loadLockfile();
  console.log(`Models directory: ${dir}\n`);
  for (const [name, entry] of Object.entries(lock.models)) {
    const installed = isInstalled(whisperFile(name as ModelName, dir));
    const sizeMb = Math.round(entry.sizeBytes / 1e6);
    const tag = installed ? "✓" : " ";
    console.log(
      `  ${tag}  ${name.padEnd(16)} ${String(sizeMb).padStart(5)} MB`,
    );
  }
}

async function cmdVerify(name: string) {
  const p = resolveModelPath(name as ModelName, resolveModelsDir(null));
  const lock = loadLockfile();
  const entry = lock.models[name as ModelName];
  if (!entry) throw new ModelManagerError(`unknown model "${name}"`);
  try {
    await fs.access(p);
  } catch {
    console.error(`Not installed: ${p}`);
    process.exit(2);
  }
  const actual = await sha256OfFile(p);
  if (actual === entry.sha256) {
    console.log(`OK: ${name} (${actual})`);
  } else {
    console.error(`MISMATCH: ${name}`);
    console.error(`  expected ${entry.sha256}`);
    console.error(`  actual   ${actual}`);
    process.exit(3);
  }
}

function usage() {
  console.error("Usage: agency-whisper <command> [args]");
  console.error(
    "  build            Compile the native addon (again after upgrading this package or Node)",
  );
  console.error(
    "  pull <model>     Download a model (e.g. base.en) and the voice-detection model",
  );
  console.error("  list             List supported models and installation status");
  console.error(
    "  verify <model>   Re-hash an installed model and compare to lockfile",
  );
  process.exit(1);
}

const [, , cmd, ...rest] = process.argv;
try {
  switch (cmd) {
    case "build":
      await cmdBuild();
      break;
    case "pull":
      if (!rest[0]) usage();
      await cmdPull(rest[0]);
      break;
    case "list":
      await cmdList();
      break;
    case "verify":
      if (!rest[0]) usage();
      await cmdVerify(rest[0]);
      break;
    default:
      usage();
  }
} catch (err) {
  console.error(`Error: ${(err as Error).message}`);
  process.exit(4);
}
