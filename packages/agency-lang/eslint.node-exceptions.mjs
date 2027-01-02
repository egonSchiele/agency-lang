// The files of the runtime and the stdlib that are Node-only for good.
//
// The lint rule in eslint.config.js bans Node modules and Node globals in
// every file a browser bundle of the runtime would contain; the files here
// are exempt, and nothing joins the list without a reason beside it. The
// spec is docs/superpowers/specs/2026-10-05-host-and-platforms.md.
//
// scripts/lint-browser-reach.mjs reads the list too. It bundles the browser
// entry point and the stdlib without entering a listed file, and fails when
// a file it reaches is not covered by the rule, or imports a listed file.

/** Node-only for good, each with the reason. An entry is a file, or a
 *  directory glob such as lib/host/node/** for every file under it.
 *  lib/runtime/browser.ts exports a stand-in for every header name that
 *  comes from one of these, and a stdlib module whose compiled file imports
 *  one is Node-only. */
export const NODE_ONLY = {
  "lib/host/node/**":
    "the host for Node, built from Node modules on purpose, and default.node.ts, which the default condition of #default-host picks",
  "lib/debugger/debuggerState.ts":
    "the debugger's state, which every program loads through the attach server; it reaches the checkpoint store through lib/index.ts",
  "lib/runtime/agencyGlobals.node.ts":
    "re-exports Node's path and os for Agency code; the browser entry point exports portable ones",
  "lib/runtime/agencyOnly.ts": "reads --agency-only from the process environment at startup",
  "lib/runtime/cliEntry.ts": "starts a program from the command line",
  "lib/runtime/cliInterruptResolution.ts":
    "the command line's endpoint for interrupts nothing handled",
  "lib/runtime/coverageCollector.ts": "tooling: writes coverage files",
  "lib/runtime/heldQuestions.ts":
    "the questions a command-line run holds for agency attach, one batch per process, kept alive by a timer",
  "lib/runtime/launchSettings.ts":
    "takes the title, seed, and output file out of the process environment at startup",
  "lib/runtime/outputCap.ts":
    "limits what a detached program saves, by wrapping the process's two output streams",
  "lib/runtime/ipc.ts": "runs a child Agency program and extends the handler chain into it",
  "lib/runtime/childStart.ts":
    "builds the command, environment and settings a child of ipc.ts starts with",
  "lib/runtime/childFolder.ts": "makes and deletes the folder of a child childStart.ts starts",
  "lib/runtime/parentSettings.ts":
    "builds the settings ipc.ts sends a child, with file paths made absolute",
  "lib/runtime/keptKey.ts": "keeps a secret key in a private file",
  "lib/runtime/compiledProgram.ts":
    "signs a compiled program with a key kept in a private file; only a host that starts child processes runs one",
  "lib/runtime/localProvider.ts": "loads a model provider module from disk",
  "lib/runtime/platform.node.ts":
    "the Node side of #platform: provider modules from disk, the coverage collector, local models, and registering a program for attach",
  "lib/runtime/providerModules.ts": "loads provider modules from disk",
  "lib/runtime/stopChild.ts": "stops a forked child process",
  "lib/runtime/subprocess-bootstrap.ts": "the child end of ipc.ts",
  "lib/runtime/template/**":
    "filling a template runs the compiler (the parser, the symbol table, and the import resolver read files); lib/types/function.ts names only its types",
  "lib/runtime/trace/traceReader.ts": "tooling: reads a trace file for the debugger",
  "lib/stdlib/agency.ts": "compiles and runs Agency code in a subprocess (std::agency)",
  "lib/stdlib/agencyFunctions.ts":
    "prepares source closures for std::agency subprocess function calls",
  "lib/stdlib/agencyEval.ts": "runs evals of agents from run directories on disk",
  "lib/stdlib/learnSource.ts":
    "finds the file a std::agency learn call names, which then runs in a subprocess",
  "lib/stdlib/args.ts":
    "std::args parses the command line with node:util's parseArgs and ends the process; a browser has no command line",
  "lib/stdlib/calendar.ts": "std::calendar signs in through std::oauth",
  "lib/stdlib/embedding.ts": "local models",
  "lib/stdlib/ffmpeg.ts": "probes for ffmpeg with spawnSync before any interrupt (std::speech)",
  "lib/stdlib/cli.ts": "the terminal UI needs the terminal's size and raw mode",
  "lib/stdlib/agentReplSession.ts":
    "agency agent's session, saved from its terminal REPL, which it tells to submit a line again",
  "lib/stdlib/agentDriver/jobControl.ts":
    "reads and stops a session's background jobs through lib/runtime/jobs/detachedJobs.ts",
  "lib/stdlib/cliEditor.ts": "hands the REPL's terminal to $EDITOR, which needs stdin's raw mode",
  "lib/stdlib/cliJobLine.ts":
    "prints a job's finish line above the REPL's readline prompt and redraws it",
  "lib/stdlib/herdr.ts": "reports the REPL's state to Herdr over its Unix socket",
  "lib/stdlib/agentServe.ts":
    "agency agent --listen: opens an http listener and reads the registry of serving sessions, through lib/serve/agent",
  "lib/stdlib/github/testUtils.ts": "a test helper",
  "lib/stdlib/hubClient.ts": "downloads model files to disk (local models)",
  "lib/stdlib/hubDownload.ts": "downloads model files to disk (local models)",
  "lib/stdlib/image.ts": "std::image generates and reads pictures through local models",
  "lib/stdlib/imageTools.ts": "runs the Python agency local serve uses (local models)",
  "lib/stdlib/llm.ts": "std::llm loads provider modules from disk",
  "lib/stdlib/localImageInputs.ts": "local models",
  "lib/stdlib/localModelList.ts": "local models",
  "lib/stdlib/localModelManifest.ts": "local models",
  "lib/stdlib/ggufModelRecord.ts": "local models",
  "lib/stdlib/ggufModelFiles.ts": "local models",
  "lib/stdlib/modelToDownload.ts": "local models",
  "lib/stdlib/localModels.ts": "starts local model servers (local models)",
  "lib/stdlib/localPython.ts": "runs Python for local models",
  "lib/stdlib/localRequest.ts": "local models",
  "lib/stdlib/mcp.ts": "std::mcp loads the @agency-lang/mcp package from node_modules",
  "lib/stdlib/mcpBridge.mjs": "the bridge std::mcp loads the package through",
  "lib/stdlib/mcpResolver.ts": "finds the @agency-lang/mcp package's entry file in node_modules",
  "lib/stdlib/mlxImage.ts": "local models",
  "lib/stdlib/mlxModelRecord.ts": "local models",
  "lib/stdlib/mlxServerModels.ts": "local models",
  "lib/stdlib/modelBackend.ts": "recognizes a model directory on disk (local models)",
  "lib/stdlib/modelDirKind.ts": "reads a model directory on disk to tell its kind (local models)",
  "lib/stdlib/modelVerify.ts":
    "hashes model files of many gigabytes in pieces; a JavaScript SHA-256 is too slow for that",
  "lib/stdlib/oauth.ts":
    "std::oauth signs in through a callback server on http, and stores tokens through oauthEncryption.ts",
  "lib/stdlib/oauthEncryption.ts":
    "encrypts stored tokens with createCipheriv; no portable cipher yet",
  "lib/stdlib/spawn.ts":
    "starts an Agency program as a process of its own, through the agency command line (std::agency)",
  "lib/runtime/jobs/runnerMain.ts":
    "the entry point of a background job's runner process, run by node with the job's folder as its argument",
  "lib/runtime/jobs/detachedJobs.ts":
    "starts a background job's runner as a process of its own, through the agency command line, as spawn.ts does",
  "lib/stdlib/jobs.ts":
    "std::jobs and startJob start and read background jobs through lib/runtime/jobs/detachedJobs.ts",
  "lib/stdlib/speech.ts": "std::speech records from a raw-mode terminal and probes ffmpeg",
  "lib/stdlib/statelog.ts":
    "std::statelog reads a statelog file through lib/eval/statelogParser.ts, which uses fs",
  "lib/stdlib/statelogReaders.ts":
    "std::statelog's log readers read a statelog through lib/runDirectory/traces.ts",
  "lib/stdlib/template.ts": "std::template fills a template, which runs the compiler",
  "lib/stdlib/runPolicy.ts":
    "resolves the command line's policy flags, and the function it calls reads a policy file with fs; only Node front-ends use it",
  "lib/stdlib/prompts.ts": "the line-mode prompts read the terminal through the prompts package",
  "lib/stdlib/vision.ts": "std::vision runs through local models",
  "lib/stdlib/workflow/**":
    "std::workflow builds its program from template fragments and parses type text, which runs the compiler",
  "lib/stdlib/visionFiles.ts": "local models",
  "lib/utils/sha256.node.ts":
    "Node crypto; the browser condition of #sha256 picks sha256.portable.ts",
  "lib/utils/path.node.ts": "Node path; the browser condition of #path picks path.portable.ts",
};
