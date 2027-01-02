// What a child program starts with: its command, its environment, its
// settings, and where its log lines go. One function, `childStart`, decides
// all of it, so a child the host contains (`sandbox.containChildren`) can't
// get one of them from somewhere else. See "A child in the host's sandbox"
// in docs/dev/runtime/subprocess-ipc.md.

import type { ForkOptions } from "child_process";
import { randomBytes } from "crypto";
import { mkdtempSync, realpathSync } from "fs";
import os from "os";
import path from "path";
import {
  allTrustedModules,
  effectiveTrustedModules,
  type TrustedModules,
} from "../compiler/trustedModules.js";
import type { AgencyConfig } from "../config/config.js";
import { AGENCY_CARRIER_ON, AGENCY_ONLY } from "../constants.js";
import { sandboxHosts, shellSandboxOf, type Host, type ShellSandbox } from "../host/host.js";
import { childSandbox, sandboxReads, withPrivateFolder } from "../host/node/childSandbox.js";
import {
  definedVariables,
  proxyVariables,
  sandboxedEnvironment,
} from "../host/node/nodeSubprocess.js";
import { sandboxProxyFor, type SandboxProxy } from "../host/node/sandboxProxy.js";
import { sandboxedTarget, type ProfileSandbox } from "../host/node/seatbelt.js";
import { expandPath } from "../stdlib/expandPath.js";
import { isStrictDescendant, safeDeleteDirectoryWithin } from "../utils.js";
import { agencyHomeDir, signingKeyDir } from "./agencyHome.js";
import { agencyOnlyNodeFlags, isAgencyOnly } from "./agencyOnly.js";
import { CAPABILITY_LOG_SETTING } from "./capabilityLog.js";
import { modelCallLimitsForChild } from "./childModelCalls.js";
import { keepChildKey, verifiedProgram, type CompiledProgramValue } from "./compiledProgram.js";
import type { LogLineEvent } from "./hooks.js";
import type { RunLimits } from "./ipc.js";
import { logReceivers } from "./logReceivers.js";
import {
  parentConfigOverrides,
  withParentConfig,
  withParentProviderModules,
  withParentStatelog,
  type ParentSettings,
} from "./parentSettings.js";
import { openLineSink } from "./platform.node.js";
import type { RuntimeContext } from "./state/context.js";
import { getSubprocessRunInfo, type SubprocessIdentity } from "./subprocessRunInfo.js";

/** What a child starts with. */
export type ChildStart = {
  /** What `fork` is given: the command around Node, and the environment. */
  fork: ForkOptions;
  configOverrides: Partial<AgencyConfig> | undefined;
  identity: Pick<SubprocessIdentity, "sandbox" | "insideSandbox" | "modelCalls" | "sendLog">;
  /** Writes a log line the child sent to the run's own log, or null for a
   *  child that writes its log itself. */
  writeLog: ((event: LogLineEvent | undefined) => void) | null;
  /** Called once the child has ended. */
  ended: () => void;
};

export type ChildStartArgs = {
  ctx: RuntimeContext<any>;
  limits: RunLimits;
  /** The folder the child starts in, as an absolute path. */
  cwd: string;
  /** The run folder the compiled program was written to. */
  runDir: string;
  /** The agency-lang package the child loads. */
  packageRoot: string;
  /** What the caller of `run` asked for, over the parent's settings. */
  explicit: Partial<AgencyConfig> | undefined;
  parent: ParentSettings;
  /** The trusted modules this child may load. */
  trustedModules: TrustedModules[];
  /** The child's id, the same after every resume. */
  sessionId: string;
};

export async function childStart(args: ChildStartArgs): Promise<ChildStart> {
  return startsContained(args.ctx) ? containedStart(args) : plainStart(args);
}

/** Whether a child of this run is contained: when the host asked for it, and
 *  always when this process is contained itself. */
function startsContained(ctx: RuntimeContext<any>): boolean {
  return ctx.containChildren || isContained();
}

function isContained(): boolean {
  return getSubprocessRunInfo().insideSandbox === true;
}

const NO_SANDBOX =
  "This program was not started. sandbox.containChildren is on, and this run's host has no sandbox it can put a program in. " +
  "Pass one with nodeHost({ sandbox }), on every resume too. It works only on macOS, and not in a process that is already in a sandbox.";

/** A copy of `compiled` that may start now, or a throw that says why it may
 *  not. `run` asks before it raises `std::run`, and again right before the
 *  start: the run may have paused in between, and been resumed on another
 *  host or from a checkpoint the program wrote itself. */
export function startableProgram(
  ctx: RuntimeContext<any>,
  compiled: unknown,
): CompiledProgramValue {
  const program = verifiedProgram(compiled, ctx.host);
  if (startsContained(ctx)) {
    requireSandbox(ctx.host);
  }
  requireTrustedFiles(ctx, program.trustedModules ?? []);
  return program;
}

/** Throw when the program loads a file this run doesn't trust. It was
 *  compiled when the run did: before a resume whose host left the folder
 *  out, or in another program. */
function requireTrustedFiles(ctx: RuntimeContext<any>, files: string[]): void {
  if (files.length === 0) {
    return;
  }
  const folders = effectiveTrustedModules(ctx).map((entry) => entry.compiled);
  const stray = files.find((file) => !folders.some((folder) => isStrictDescendant(folder, file)));
  if (stray !== undefined) {
    throw new Error(
      `This program was not started. It loads ${stray}, which is not in a folder this run trusts. ` +
        "The host names those folders in sandbox.trustedModules, and a hostConfig that does must be passed on every resume.",
    );
  }
}

/** The host's sandbox, or a throw. A program is never started without the
 *  sandbox its host asked for. */
function requireSandbox(host: Host): ShellSandbox {
  const sandbox = shellSandboxOf(host);
  if (sandbox === null) {
    throw new Error(NO_SANDBOX);
  }
  return sandbox;
}

export function buildForkOptions(args: { limits: RunLimits; cwd?: string }): ForkOptions {
  const memoryMb = Math.max(1, Math.floor(args.limits.memory / (1024 * 1024)));
  // The child gets the parent's environment minus the capability log: a
  // child writing into the parent's log would have every host use covered
  // by the parent's `run` frame, whatever the child's own tags say.
  const { [CAPABILITY_LOG_SETTING]: _capabilityLog, ...inherited } = process.env;
  const env: NodeJS.ProcessEnv = { ...inherited, AGENCY_IPC: "1" };
  // Set from this process's own setting, since the program may have changed
  // the variable with `setEnv`.
  if (isAgencyOnly()) {
    env[AGENCY_ONLY] = AGENCY_CARRIER_ON;
  }
  return {
    stdio: ["pipe", "pipe", "pipe", "ipc"],
    env,
    execArgv: [`--max-old-space-size=${memoryMb}`, ...agencyOnlyNodeFlags(isAgencyOnly())],
    ...(args.cwd ? { cwd: args.cwd } : {}),
  };
}

function plainStart(args: ChildStartArgs): ChildStart {
  const { ctx } = args;
  const inherited = withParentConfig(args.explicit, parentConfigOverrides(args.parent));
  const withModules = withParentProviderModules(inherited, ctx.providerModules);
  return {
    fork: buildForkOptions(args),
    configOverrides: withParentStatelog(withModules, ctx.getStatelogSink()),
    identity: {
      sandbox: shellSandboxOf(ctx.host),
      modelCalls: modelCallLimitsForChild(
        ctx.restrictChildModelCalls,
        args.parent.smoltalkDefaults,
      ),
      sendLog: logReceivers(ctx).length > 0,
    },
    writeLog: null,
    ended: () => {},
  };
}

async function containedStart(args: ChildStartArgs): Promise<ChildStart> {
  const { ctx } = args;
  const code = sandboxFor(args);
  if (!sandboxReads(code, args.cwd)) {
    throw new Error(
      `This program was not started. Its folder is ${args.cwd}, and the sandbox doesn't let it read that folder. ` +
        "Add the folder to the sandbox's readable folders, or pass another cwd.",
    );
  }
  const proxy = isContained() ? null : await proxyFor(code);
  const log = containedLog(args);
  const folder = privateFolder(args);
  const sandbox = withPrivateFolder(code, folder);
  return {
    fork: containedFork(args, { sandbox, proxy, folder }),
    configOverrides: { ...withoutKeys(args), ...log.settings },
    identity: {
      sandbox,
      insideSandbox: true,
      modelCalls: modelCallLimitsForChild(ctx.restrictChildModelCalls, {}),
      sendLog: log.write !== null || logReceivers(ctx).length > 0,
    },
    writeLog: log.write,
    ended: () => {
      safeDeleteDirectoryWithin(path.dirname(folder), folder);
      proxy?.blockedSites().forEach((site) => ctx.host.subprocess.reportBlockedSite?.(site));
    },
  };
}

/** The sandbox the child runs in, before its own folder is added. A child of
 *  a contained process runs in the one that process is in. */
function sandboxFor(args: ChildStartArgs): ProfileSandbox {
  const { ctx } = args;
  const sandbox = requireSandbox(ctx.host);
  if (isContained()) {
    return sandbox;
  }
  return childSandbox(sandbox, {
    node: process.execPath,
    runDir: args.runDir,
    packageRoot: args.packageRoot,
    agencyHome: agencyHomeDir(ctx.host),
    signingKeys: signingKeyDir(ctx.host),
    hostCode: allTrustedModules(ctx).flatMap((entry) => [entry.source, entry.compiled]),
    loads: args.trustedModules.map((entry) => entry.compiled),
  });
}

/** A new folder for one child: its temporary folder, with an Agency home of
 *  its own in it. The child compiles the programs it starts there. In a
 *  folder it shared with a program outside the sandbox, it could change what
 *  that program is about to run. */
function privateFolder(args: ChildStartArgs): string {
  const folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agency-child-")));
  keepChildKey(args.ctx.host, ownHome(folder), args.sessionId);
  return folder;
}

function ownHome(folder: string): string {
  return path.join(folder, "agency-home");
}

/** The proxy one child reaches its sites through. */
type ChildProxy = { port: number; caller: string; blockedSites: () => string[] };

async function proxyFor(sandbox: ShellSandbox): Promise<ChildProxy | null> {
  const hosts = sandboxHosts(sandbox);
  if (hosts.length === 0) {
    return null;
  }
  const proxy: SandboxProxy = await sandboxProxyFor(hosts);
  const caller = randomBytes(8).toString("hex");
  const sinceMs = Date.now();
  return { port: proxy.port, caller, blockedSites: () => proxy.blockedFor({ caller, sinceMs }) };
}

/** Variables that hold settings or code of the parent's, which the filter
 *  by name lets through. */
const PARENT_ONLY_VARIABLES = ["AGENCY_CONFIG_OVERRIDES", "AGENCY_PROVIDER_MODULES"];

function containedFork(
  args: ChildStartArgs,
  start: { sandbox: ProfileSandbox; proxy: ChildProxy | null; folder: string },
): ForkOptions {
  const plain = buildForkOptions(args);
  const inherited = definedVariables(plain.env ?? {});
  for (const name of PARENT_ONLY_VARIABLES) {
    delete inherited[name];
  }
  const own = { TMPDIR: start.folder, AGENCY_HOME: ownHome(start.folder) };
  if (isContained()) {
    // macOS puts this child in the sandbox this process is in, and refuses
    // another one. This process's own variables were filtered when it
    // started, and they say where the proxy is.
    return { ...plain, env: { ...inherited, ...own } };
  }
  const port = start.proxy?.port ?? null;
  const target = sandboxedTarget(
    { file: process.execPath, args: [...(plain.execArgv ?? [])] },
    start.sandbox,
    port,
  );
  return {
    ...plain,
    // `fork` runs `execPath ...execArgv <script>`, which here is
    // `sandbox-exec <profile> node <flags> <script>`. sandbox-exec becomes
    // Node, so the process `fork` returns is the child itself.
    execPath: target.file,
    execArgv: target.args,
    env: sandboxedEnvironment(inherited, {
      ...start.sandbox.environment,
      ...proxyVariables(port, start.proxy?.caller),
      ...own,
    }),
  };
}

/** The settings the child inherits, without the ones that hold a key, name
 *  a server, or load code. Its log is the parent's to write. */
function withoutKeys(args: ChildStartArgs): Partial<AgencyConfig> {
  const inherited = withParentConfig(args.explicit, parentConfigOverrides(args.parent));
  const { log: _log, observability: _observability, client, ...settings } = inherited;
  const { apiKey: _apiKey, baseUrl: _baseUrl, providerModules: _modules, ...model } = client ?? {};
  return { ...settings, client: model };
}

type ContainedLog = { settings: Partial<AgencyConfig>; write: ChildStart["writeLog"] };

/** A contained child can't write the run's log file, and has no key for its
 *  log server. It makes its log lines and sends them, and the parent writes
 *  them: to the file `run(logFile:)` named, or else to the run's own log. */
function containedLog(args: ChildStartArgs): ContainedLog {
  const { ctx, explicit } = args;
  const ownFile = explicit?.log?.logFile;
  if (ownFile !== undefined) {
    const file = path.resolve(args.cwd, expandPath(ownFile, ctx.host.system.homeDir()));
    const append = openLineSink(file);
    return {
      settings: { observability: true },
      write: (event) => ctx.statelogClient.writeChildLine(event?.line, append),
    };
  }
  const { observability, maxValueChars, metadata } = ctx.getStatelogSink();
  if (!observability) {
    return { settings: {}, write: null };
  }
  const log: NonNullable<AgencyConfig["log"]> = {};
  if (maxValueChars !== undefined) {
    log.maxValueChars = maxValueChars;
  }
  if (metadata !== undefined) {
    log.metadata = metadata;
  }
  return {
    settings: { observability: true, log },
    write: (event) => ctx.statelogClient.writeChildLine(event?.line),
  };
}
