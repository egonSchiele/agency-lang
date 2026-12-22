import fs from "fs";
import path from "path";
import process from "process";
import { fileURLToPath, pathToFileURL } from "url";
import { loadConfig } from "./commands.js";
import { compile } from "@/compiler/defaultSession.js";
import { formatErrors } from "../typeChecker/index.js";
import { collectServeMetadata } from "../serve/metadata.js";
import { unwrapServedInvocationOutcome } from "../runtime/invocationUsage.js";
import type { ServedInvocationOutcome } from "../runtime/invocationUsage.js";
import { discoverExports } from "../serve/discovery.js";
import { createMcpHandler, startStdioServer, mcpToolSummaryLines } from "../serve/mcp/adapter.js";
import type { McpConfig } from "../serve/mcp/adapter.js";
import {
  startMcpHttpServer,
  DEFAULT_MCP_PATH,
  DEFAULT_MCP_PORT,
} from "../serve/mcp/httpTransport.js";
import { startHttpServer } from "../serve/http/adapter.js";
import { exitOnShutdownSignal } from "../serve/shutdown.js";
import { DEFAULT_HOST } from "../serve/http/security.js";
import { createLogger } from "../logger.js";
import { VERSION } from "../stdlib/version.js";
import type { ServedExportedItem } from "../serve/types.js";
import type { InterruptEffect } from "../symbolTable.js";
import type { InterruptHandlers } from "../serve/mcp/interruptLoop.js";
import { PolicyStore } from "../serve/policyStore.js";
import * as esbuild from "esbuild";
import renderStandaloneHttp from "../templates/cli/standaloneHttp.js";
import renderStandaloneMcp from "../templates/cli/standaloneMcp.js";
import renderStandaloneMcpHttp from "../templates/cli/standaloneMcpHttp.js";

type CompileResult = {
  outputPath: string;
  moduleId: string;
  exportedNodeNames: string[];
  interruptEffectsByName: Record<string, InterruptEffect[]>;
};

function compileForServe(file: string, options: { quiet?: boolean } = {}): CompileResult {
  const config = loadConfig();
  // loadConfig() read the working directory's config.
  const outputPath = compile(config, file, undefined, {
    quiet: options.quiet,
    configDir: process.cwd(),
  });
  if (!outputPath) {
    throw new Error(`Compilation failed for ${file}`);
  }

  // collectServeMetadata builds its own SymbolTable and runs its own type-check
  // pass (a second one beyond compile()'s) so the helper stays self-contained
  // and reusable by non-CLI hosts. The extra pass is CLI-startup cost only, not
  // per-request, so it is a deliberate simplicity-over-sharing tradeoff.
  const { moduleId, exportedNodeNames, interruptEffectsByName, errors } = collectServeMetadata({
    filePath: file,
    config,
  });

  // Report type-check diagnostics gathered while collecting metadata.
  const typeErrors = errors.filter((e) => e.severity !== "warning");
  const warnings = errors.filter((e) => e.severity === "warning");
  if (typeErrors.length > 0) {
    console.error(formatErrors(typeErrors));
  }
  if (warnings.length > 0) {
    console.error(formatErrors(warnings));
  }

  return { outputPath, moduleId, exportedNodeNames, interruptEffectsByName };
}

async function loadAndDiscover(
  compileResult: CompileResult,
): Promise<{ exports: ServedExportedItem[]; moduleExports: Record<string, unknown> }> {
  const moduleUrl = pathToFileURL(path.resolve(compileResult.outputPath)).href;
  // eslint-disable-next-line no-restricted-syntax -- compiled module URL is only known at runtime
  const mod = await import(moduleUrl);
  const moduleExports = mod as Record<string, unknown>;

  const toolRegistry = (moduleExports.__toolRegistry as Record<string, any>) ?? {};

  const exports = discoverExports({
    toolRegistry,
    moduleExports,
    moduleId: compileResult.moduleId,
    exportedNodeNames: compileResult.exportedNodeNames,
    interruptEffectsByName: compileResult.interruptEffectsByName,
  });

  return { exports, moduleExports };
}

export type McpTransport = "stdio" | "http";

export async function serveMcp(
  file: string,
  options: {
    name?: string;
    standalone?: boolean;
    transport?: string;
    port?: string;
    host?: string;
    path?: string;
    apiKey?: string;
    apiKeyEnv?: string;
  },
): Promise<void> {
  const transport = parseTransport(options.transport);

  if (transport === "stdio") {
    rejectHttpOnlyOptions(options);
  }

  // For the stdio transport, stdout is the JSON-RPC protocol channel, so the
  // compiler's `input → output` progress line must be suppressed to avoid
  // corrupting the stream. (Standalone bundles are pre-compiled, so this only
  // matters for the in-process runtime server.)
  const compileResult = compileForServe(file, {
    quiet: transport === "stdio" && !options.standalone,
  });
  const serverName = options.name ?? path.basename(file, ".agency");

  if (options.standalone) {
    if (transport === "http") {
      const httpOpts = resolveMcpHttpOptions(options);
      await generateStandalone("mcp-http", compileResult, file, {
        serverName,
        port: httpOpts.port,
        host: httpOpts.host,
        mcpPath: httpOpts.mcpPath,
        apiKeyEnv: httpOpts.apiKeyEnv,
      });
    } else {
      await generateStandalone("mcp", compileResult, file, { serverName });
    }
    return;
  }

  const { exports, moduleExports } = await loadAndDiscover(compileResult);
  const policyStore = new PolicyStore(serverName);

  // The compiled module's hasInterrupts checks raw data, but respondToInterrupts
  // returns { data: ... }. We normalize here so the interrupt loop sees a
  // consistent shape.
  const rawHasInterrupts = moduleExports.hasInterrupts as (data: unknown) => boolean;
  const rawRespondToInterruptsForServe = moduleExports.__respondToInterruptsForServe as (
    interrupts: unknown[],
    responses: unknown[],
  ) => Promise<ServedInvocationOutcome<{ data: unknown }>>;

  const interruptHandlers: InterruptHandlers = {
    hasInterrupts: rawHasInterrupts,
    // Unwrap the serve outcome (rethrowing the original error) then the
    // RunNodeResult's `{ data }`; MCP does not expose usage in v1.
    respondToInterrupts: async (interrupts, responses) => {
      const result = unwrapServedInvocationOutcome(
        await rawRespondToInterruptsForServe(interrupts, responses),
      );
      return result.data;
    },
  };

  const mcpConfig: McpConfig = {
    serverName,
    serverVersion: VERSION,
    exports,
    policyConfig: { policyStore, interruptHandlers },
  };
  const handler = createMcpHandler(mcpConfig);
  const toolSummary = mcpToolSummaryLines(mcpConfig);

  if (transport === "http") {
    const { port, host, mcpPath, apiKey } = resolveMcpHttpOptions(options, {
      readApiKeyAtServeTime: true,
    });
    const server = startMcpHttpServer({
      handler,
      port,
      host,
      path: mcpPath,
      apiKey,
      logger: createLogger("info"),
      toolSummary,
    });
    exitOnShutdownSignal(server);
    return;
  }

  startStdioServer(handler, toolSummary);
  exitOnShutdownSignal();
}

function parseTransport(value: string | undefined): McpTransport {
  if (value === undefined || value === "stdio") return "stdio";
  if (value === "http") return "http";
  throw new Error(`Unknown MCP transport '${value}'. Expected 'stdio' or 'http'.`);
}

function rejectHttpOnlyOptions(options: {
  port?: string;
  host?: string;
  path?: string;
  apiKey?: string;
  apiKeyEnv?: string;
}): void {
  const httpFlags = ["port", "host", "path", "apiKey", "apiKeyEnv"] as const;
  for (const flag of httpFlags) {
    if (options[flag] !== undefined) {
      throw new Error(
        `--${kebab(flag)} requires --transport http (the default stdio transport ignores network options).`,
      );
    }
  }
}

function kebab(name: string): string {
  return name.replace(/([A-Z])/g, "-$1").toLowerCase();
}

type ResolvedMcpHttpOptions = {
  port: number;
  host: string;
  mcpPath: string;
  /** Only populated when readApiKeyAtServeTime is true (non-standalone). */
  apiKey: string | undefined;
  apiKeyEnv: string;
};

function resolveMcpHttpOptions(
  options: {
    port?: string;
    host?: string;
    path?: string;
    apiKey?: string;
    apiKeyEnv?: string;
    standalone?: boolean;
  },
  resolveOpts: { readApiKeyAtServeTime?: boolean } = {},
): ResolvedMcpHttpOptions {
  const port = parseInt(options.port ?? String(DEFAULT_MCP_PORT), 10);
  if (isNaN(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${options.port}`);
  }

  const host = options.host ?? DEFAULT_HOST;
  const mcpPath = options.path ?? DEFAULT_MCP_PATH;

  if (options.apiKey !== undefined && options.apiKeyEnv !== undefined) {
    throw new Error("--api-key and --api-key-env are mutually exclusive.");
  }

  if (options.standalone && options.apiKey !== undefined) {
    throw new Error(
      "--api-key cannot be used with --standalone. Use --api-key-env <name> so the bundle reads the key from the named environment variable at runtime (default: API_KEY).",
    );
  }

  const apiKeyEnv = options.apiKeyEnv ?? "API_KEY";

  let apiKey: string | undefined;
  if (resolveOpts.readApiKeyAtServeTime) {
    if (options.apiKeyEnv !== undefined) {
      apiKey = process.env[options.apiKeyEnv];
      if (!apiKey) {
        throw new Error(
          `Environment variable '${options.apiKeyEnv}' is not set or empty (required by --api-key-env).`,
        );
      }
    } else {
      apiKey = options.apiKey;
    }
  }

  return { port, host, mcpPath, apiKey, apiKeyEnv };
}

export async function serveHttp(
  file: string,
  options: {
    port?: string;
    host?: string;
    apiKey?: string;
    apiKeyEnv?: string;
    standalone?: boolean;
  },
): Promise<void> {
  const compileResult = compileForServe(file);

  const port = parseInt(options.port ?? "3545", 10);
  if (isNaN(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${options.port}`);
  }

  if (options.apiKey !== undefined && options.apiKeyEnv !== undefined) {
    throw new Error("--api-key and --api-key-env are mutually exclusive.");
  }

  if (options.standalone) {
    if (options.apiKey !== undefined) {
      throw new Error(
        "--api-key cannot be used with --standalone. The standalone bundle reads the key from an environment variable at runtime; use --api-key-env <name> to choose which one (default: API_KEY).",
      );
    }
    await generateStandalone("http", compileResult, file, {
      port,
      host: options.host ?? DEFAULT_HOST,
      apiKeyEnv: options.apiKeyEnv ?? "API_KEY",
    });
    return;
  }

  // Non-standalone: --api-key-env reads the key from the named env var at
  // serve time (preferred — the key never appears in argv). --api-key is
  // still accepted for ad-hoc use but exposes the key in process listings.
  let apiKey: string | undefined;
  if (options.apiKeyEnv !== undefined) {
    apiKey = process.env[options.apiKeyEnv];
    if (!apiKey) {
      throw new Error(
        `Environment variable '${options.apiKeyEnv}' is not set or empty (required by --api-key-env).`,
      );
    }
  } else {
    apiKey = options.apiKey;
  }

  const { exports, moduleExports } = await loadAndDiscover(compileResult);
  const logger = createLogger("info");

  const server = startHttpServer({
    exports,
    port,
    host: options.host,
    apiKey,
    logger,
    hasInterrupts: moduleExports.hasInterrupts as (data: unknown) => boolean,
    respondToInterrupts: moduleExports.__respondToInterruptsForServe as (
      interrupts: unknown[],
      responses: unknown[],
    ) => Promise<ServedInvocationOutcome<unknown>>,
  });
  exitOnShutdownSignal(server);
}

type StandaloneHttpOptions = {
  port: number;
  host: string;
  apiKeyEnv: string;
};
type StandaloneMcpOptions = { serverName: string };
type StandaloneMcpHttpOptions = {
  serverName: string;
  port: number;
  host: string;
  mcpPath: string;
  apiKeyEnv: string;
};
type StandaloneMode = "http" | "mcp" | "mcp-http";

/**
 * Resolve an absolute path inside `dist/` from the currently running compiled
 * file. At runtime this file lives at `dist/lib/cli/serve.js`, so we go up two
 * levels to reach `dist/` and then join the requested path. The result is
 * normalized to forward slashes so it works as an import specifier on Windows
 * (esbuild does not accept backslash-separated import paths).
 */
function distPath(relativeToDist: string): string {
  const here = fileURLToPath(import.meta.url);
  const distDir = path.resolve(path.dirname(here), "..", "..");
  return toPosixPath(path.join(distDir, relativeToDist));
}

function toPosixPath(p: string): string {
  return p.replace(/\\/g, "/");
}

function buildHttpEntrypoint(
  compiledAbsPath: string,
  compileResult: CompileResult,
  options: StandaloneHttpOptions,
): string {
  return renderStandaloneHttp({
    compiledModulePath: JSON.stringify(toPosixPath(compiledAbsPath)),
    discoveryPath: JSON.stringify(distPath("lib/serve/discovery.js")),
    httpAdapterPath: JSON.stringify(distPath("lib/serve/http/adapter.js")),
    loggerPath: JSON.stringify(distPath("lib/logger.js")),
    moduleId: JSON.stringify(compileResult.moduleId),
    exportedNodeNamesJson: JSON.stringify(compileResult.exportedNodeNames),
    interruptEffectsByNameJson: JSON.stringify(compileResult.interruptEffectsByName),
    defaultPort: JSON.stringify(String(options.port)),
    defaultHost: JSON.stringify(options.host),
    apiKeyEnv: JSON.stringify(options.apiKeyEnv),
  });
}

function buildMcpEntrypoint(
  compiledAbsPath: string,
  compileResult: CompileResult,
  options: StandaloneMcpOptions,
  serverVersion: string,
): string {
  return renderStandaloneMcp({
    compiledModulePath: JSON.stringify(toPosixPath(compiledAbsPath)),
    discoveryPath: JSON.stringify(distPath("lib/serve/discovery.js")),
    mcpAdapterPath: JSON.stringify(distPath("lib/serve/mcp/adapter.js")),
    policyStorePath: JSON.stringify(distPath("lib/serve/policyStore.js")),
    moduleId: JSON.stringify(compileResult.moduleId),
    exportedNodeNamesJson: JSON.stringify(compileResult.exportedNodeNames),
    interruptEffectsByNameJson: JSON.stringify(compileResult.interruptEffectsByName),
    serverName: JSON.stringify(options.serverName),
    serverVersion: JSON.stringify(serverVersion),
  });
}

function buildMcpHttpEntrypoint(
  compiledAbsPath: string,
  compileResult: CompileResult,
  options: StandaloneMcpHttpOptions,
  serverVersion: string,
): string {
  return renderStandaloneMcpHttp({
    compiledModulePath: JSON.stringify(toPosixPath(compiledAbsPath)),
    discoveryPath: JSON.stringify(distPath("lib/serve/discovery.js")),
    mcpAdapterPath: JSON.stringify(distPath("lib/serve/mcp/adapter.js")),
    mcpHttpTransportPath: JSON.stringify(distPath("lib/serve/mcp/httpTransport.js")),
    policyStorePath: JSON.stringify(distPath("lib/serve/policyStore.js")),
    loggerPath: JSON.stringify(distPath("lib/logger.js")),
    moduleId: JSON.stringify(compileResult.moduleId),
    exportedNodeNamesJson: JSON.stringify(compileResult.exportedNodeNames),
    interruptEffectsByNameJson: JSON.stringify(compileResult.interruptEffectsByName),
    serverName: JSON.stringify(options.serverName),
    serverVersion: JSON.stringify(serverVersion),
    defaultPort: JSON.stringify(String(options.port)),
    defaultHost: JSON.stringify(options.host),
    defaultPath: JSON.stringify(options.mcpPath),
    apiKeyEnv: JSON.stringify(options.apiKeyEnv),
  });
}

async function generateStandalone(
  mode: StandaloneMode,
  compileResult: CompileResult,
  originalFile: string,
  options: StandaloneHttpOptions | StandaloneMcpOptions | StandaloneMcpHttpOptions,
): Promise<void> {
  const baseName = path.basename(originalFile, ".agency");
  const outfile = baseName + ".server.js";
  const compiledAbsPath = path.resolve(compileResult.outputPath);
  const entrypointPath = path.join(
    path.dirname(compiledAbsPath),
    `${baseName}.standalone-entry.mjs`,
  );

  const entrypointSource = buildEntrypoint(mode, compiledAbsPath, compileResult, options);

  fs.writeFileSync(entrypointPath, entrypointSource);

  let bundleSucceeded = false;
  try {
    await esbuild.build({
      entryPoints: [entrypointPath],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile,
      external: ["node-llama-cpp", "node-llama-cpp/*", "@node-llama-cpp/*", "@reflink/*"],
      banner: {
        js:
          "// Generated by Agency — standalone " +
          mode +
          " server\n" +
          'import { createRequire as __createRequire } from "module"; const require = __createRequire(import.meta.url);',
      },
    });
    bundleSucceeded = true;
  } finally {
    // Always remove the temp entrypoint we created.
    safeUnlink(entrypointPath);
    // Only delete the intermediate compiled JS on success, and only if the
    // basename matches what compile() would produce (defends against an
    // accidentally-misconfigured outputPath pointing at a hand-written file).
    if (bundleSucceeded && path.basename(compiledAbsPath) === `${baseName}.js`) {
      safeUnlink(compiledAbsPath);
    }
  }

  console.log(`Standalone ${mode} server written to ${outfile}`);
}

function buildEntrypoint(
  mode: StandaloneMode,
  compiledAbsPath: string,
  compileResult: CompileResult,
  options: StandaloneHttpOptions | StandaloneMcpOptions | StandaloneMcpHttpOptions,
): string {
  switch (mode) {
    case "http":
      return buildHttpEntrypoint(compiledAbsPath, compileResult, options as StandaloneHttpOptions);
    case "mcp":
      return buildMcpEntrypoint(
        compiledAbsPath,
        compileResult,
        options as StandaloneMcpOptions,
        VERSION,
      );
    case "mcp-http":
      return buildMcpHttpEntrypoint(
        compiledAbsPath,
        compileResult,
        options as StandaloneMcpHttpOptions,
        VERSION,
      );
  }
}

function safeUnlink(p: string): void {
  if (!fs.existsSync(p)) return;
  try {
    fs.unlinkSync(p);
  } catch (err) {
    console.warn(
      `Failed to remove temporary file ${p}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
