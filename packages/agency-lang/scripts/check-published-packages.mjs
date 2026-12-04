// Loads the packages in packages/ that are published on npm, as users get
// them, next to a given agency-lang. A package built against an older
// agency-lang can stop loading when agency-lang moves or removes a file it
// imports (kokoro 0.1.1 and lora 0.0.1 imported stdlib-lib/contained.js,
// which 0.52 deleted). Building the packages from source can't catch that:
// the source is usually fixed already. Only the published copy shows it.
//
//   node scripts/check-published-packages.mjs
//       every published package, at its latest version on npm, next to the
//       agency-lang in this checkout (packed from the build; run `make` first)
//   node scripts/check-published-packages.mjs --agency-lang 0.52.1
//       the same, next to agency-lang 0.52.1 from npm
//   node scripts/check-published-packages.mjs --agency-lang 0.52.1 --package lora.tgz
//       only that tarball, before it is published. Stale entries are not
//       checked, so another package's state can't block a publish.
//   --stale=warn|fail
//       what a stale known-broken entry does (default fail)
//
// Each package is installed in its own temp project, so one package's
// failure stays one line. Install scripts stay blocked. That is safe today
// because whisper-local loads its native addon inside transcribe(), not on
// import. A package that loads a native addon on import would fail here
// for reasons that have nothing to do with agency-lang.
//
// When a change to agency-lang breaks a published package on purpose, see
// "Breaking a published package" in docs/dev/stdlib/published-packages.md.
import { spawn } from "child_process";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(scriptsDir, "..");
const packagesDir = path.resolve(packageRoot, "..");
const KNOWN_BROKEN_FILE = path.join(scriptsDir, "published-packages-known-broken.json");
const LOAD_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 600_000;
const CONCURRENCY = 4;

const USAGE =
  "usage: check-published-packages.mjs [--agency-lang <version>] [--package <tarball>] [--stale=warn|fail]";

function parseArgs(argv) {
  const args = { agencyLang: null, tarball: null, stale: "fail" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--agency-lang" && i + 1 < argv.length) {
      args.agencyLang = argv[++i];
    } else if (arg === "--package" && i + 1 < argv.length) {
      args.tarball = path.resolve(argv[++i]);
    } else if (arg === "--stale=warn" || arg === "--stale=fail") {
      args.stale = arg.slice("--stale=".length);
    } else {
      throw new Error(`unknown argument ${arg}\n${USAGE}`);
    }
  }
  return args;
}

/** Runs a command and resolves with its exit code and output. Never rejects. */
function run(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout ?? LOAD_TIMEOUT_MS);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + String(err) });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: signal ? -1 : code, stdout, stderr: signal ? `${stderr}killed (${signal})` : stderr });
    });
  });
}

async function runOrThrow(command, args, options) {
  const out = await run(command, args, options);
  if (out.code !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed:\n${out.stderr || out.stdout}`);
  }
  return out.stdout;
}

/** The first line worth showing from an error's output. */
function firstErrorLine(text) {
  const lines = text.split("\n").map((line) => line.trim());
  const error =
    lines.find((line) => /^[A-Za-z]*Error( \[[A-Z_]+\])?: /.test(line)) ??
    lines.find((line) => line.startsWith("npm error") && !/^npm error (code|syscall|errno|A complete log)\b/.test(line)) ??
    lines.find((line) => line !== "");
  return (error ?? "no output").slice(0, 300);
}

async function packedAgencyLang(tempRoot) {
  const out = await runOrThrow("pnpm", ["pack", "--pack-destination", tempRoot], {
    cwd: packageRoot,
    timeout: INSTALL_TIMEOUT_MS,
  });
  const tarball = out.trim().split("\n").pop().trim();
  const { version } = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  return { spec: `file:${path.resolve(tempRoot, tarball)}`, version };
}

function readTarballPackageJson(tarball) {
  return run("tar", ["-xzOf", tarball, "package/package.json"]).then((out) => {
    if (out.code !== 0) {
      throw new Error(`cannot read package.json from ${tarball}: ${out.stderr}`);
    }
    return JSON.parse(out.stdout);
  });
}

/** Every package in packages/ that is published, with its latest version. */
async function publishedTargets() {
  const targets = [];
  const skipped = [];
  for (const dir of readdirSync(packagesDir).sort()) {
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(path.join(packagesDir, dir, "package.json"), "utf8"));
    } catch {
      continue;
    }
    if (manifest.private || manifest.name === "agency-lang") {
      continue;
    }
    const view = await run("npm", ["view", manifest.name, "version"], { timeout: INSTALL_TIMEOUT_MS });
    // Only a 404 means "never published". Any other failure (a registry
    // timeout, a 5xx, a rate limit) stops the check: skipping the package
    // would pass without loading it.
    if (view.code !== 0 && /\bE404\b/.test(view.stderr)) {
      skipped.push(manifest.name);
      continue;
    }
    const version = view.stdout.trim();
    if (view.code !== 0 || version === "") {
      throw new Error(`npm view ${manifest.name} version failed: ${firstErrorLine(view.stderr)}`);
    }
    targets.push({ name: manifest.name, version, spec: version });
  }
  return { targets, skipped };
}

/** The import specifiers for every entry a package exports, except
 *  package.json and patterns. */
function entriesOf(name, manifest) {
  const exports = manifest.exports;
  if (exports === undefined || typeof exports === "string") {
    return [name];
  }
  return Object.keys(exports)
    .filter((key) => !key.includes("*") && !key.endsWith(".json"))
    .map((key) => (key === "." ? name : name + key.slice(1)));
}

/** The peer that npm could not satisfy, as npm names it, such as
 *  `peer agency-lang@">=0.52.1" from @agency-lang/kokoro@0.1.2`. It may be a
 *  peer other than agency-lang (mcp has one on zod). */
function unresolvedPeer(stderr) {
  const lines = stderr.split("\n").map((line) => line.replace(/^npm error\s*/, "").trim());
  const at = lines.indexOf("Could not resolve dependency:");
  return at >= 0 && lines[at + 1] ? lines[at + 1] : firstErrorLine(stderr);
}

/** Installs one package next to agency-lang and loads each of its entries.
 *  Resolves with `null` when everything loads, or the reason it doesn't. */
async function check(target, agencyLang, tempRoot) {
  const dir = mkdtempSync(path.join(tempRoot, "project-"));
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "published-package-check",
      private: true,
      type: "module",
      dependencies: { "agency-lang": agencyLang.spec, [target.name]: target.spec },
    }),
  );
  const install = await run(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"],
    { cwd: dir, timeout: INSTALL_TIMEOUT_MS },
  );
  if (install.code !== 0) {
    if (install.stderr.includes("ERESOLVE")) {
      return `npm refused the install: ${unresolvedPeer(install.stderr)}, with agency-lang ${agencyLang.version}`;
    }
    return `npm install failed: ${firstErrorLine(install.stderr)}`;
  }
  const installed = JSON.parse(
    readFileSync(path.join(dir, "node_modules", ...target.name.split("/"), "package.json"), "utf8"),
  );
  for (const entry of entriesOf(target.name, installed)) {
    const load = await run(
      process.execPath,
      ["--input-type=module", "-e", `await import(${JSON.stringify(entry)});`],
      { cwd: dir },
    );
    if (load.code !== 0) {
      // Paths inside the temp project say nothing; keep them from node_modules on.
      const message = firstErrorLine(load.stderr.replaceAll(`${realpathSync(dir)}/`, "").replaceAll(`${dir}/`, ""));
      return `${entry}: ${message}`;
    }
  }
  return null;
}

async function mapWithLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const knownBroken = JSON.parse(readFileSync(KNOWN_BROKEN_FILE, "utf8"));
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "published-packages-"));
  try {
    const agencyLang = args.agencyLang
      ? { spec: args.agencyLang, version: args.agencyLang }
      : await packedAgencyLang(tempRoot);

    let targets;
    let skipped = [];
    if (args.tarball) {
      const manifest = await readTarballPackageJson(args.tarball);
      targets = [{ name: manifest.name, version: manifest.version, spec: `file:${args.tarball}` }];
    } else {
      ({ targets, skipped } = await publishedTargets());
    }

    console.log(`Loading ${targets.length} package(s) with agency-lang ${agencyLang.version}\n`);
    const reasons = await mapWithLimit(targets, CONCURRENCY, (target) => check(target, agencyLang, tempRoot));

    const width = Math.max(...targets.map((t) => `${t.name} ${t.version}`.length), 0) + 2;
    let failures = 0;
    const stale = [];
    targets.forEach((target, i) => {
      const label = `${target.name} ${target.version}`.padEnd(width);
      const known = knownBroken[`${target.name}@${target.version}`];
      const reason = reasons[i];
      if (reason === null) {
        console.log(`${label}loads`);
        if (known !== undefined) {
          stale.push(`${target.name}@${target.version} is listed as broken but loads`);
        }
      } else if (known !== undefined) {
        console.log(`${label}fails, as expected (${known})\n${" ".repeat(width)}${reason}`);
      } else {
        failures++;
        console.log(`${label}FAILS  ${reason}`);
      }
    });
    for (const name of skipped) {
      console.log(`${name.padEnd(width)}not on npm, skipped`);
    }

    // Stale entries are about the whole list, so a single-tarball check
    // leaves them alone.
    if (!args.tarball) {
      const tested = new Map(targets.map((t) => [t.name, t.version]));
      for (const key of Object.keys(knownBroken)) {
        const at = key.lastIndexOf("@");
        const name = key.slice(0, at);
        const version = key.slice(at + 1);
        if (tested.get(name) !== version) {
          stale.push(`${key} is listed as broken, but the latest ${name} is ${tested.get(name) ?? "not on npm"}`);
        }
      }
    }

    if (stale.length > 0) {
      console.log(`\nStale entries in ${path.relative(process.cwd(), KNOWN_BROKEN_FILE)}; remove them:`);
      for (const line of stale) {
        console.log(`  ${line}`);
      }
    }
    if (failures > 0) {
      console.log(
        `\n${failures} published package(s) no longer load with agency-lang ${agencyLang.version}.\n` +
          "If agency-lang moved or removed something they import, keep the old path working\n" +
          "for a release (often a one-line re-export). If that can't work, list the package in\n" +
          "scripts/published-packages-known-broken.json and republish it after the release.\n" +
          "See docs/dev/stdlib/published-packages.md.",
      );
    }
    const staleFails = stale.length > 0 && args.stale === "fail";
    process.exitCode = failures > 0 || staleFails ? 1 : 0;
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
