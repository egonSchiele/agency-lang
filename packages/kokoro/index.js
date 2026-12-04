import { print, printJSON, input, sleep, saveDraft, _guard, _budgetOutcome, _pairsOf, _prepareFileFor, read, write, writeBinary, readBinary, range, callback, map, mapWithIndex, filter, exclude, find, findIndex, reduce, flatMap, every, some, count, sortBy, unique, groupBy, flatten, setAgentCwd, getAgentCwd, applyAgentCwd, Call } from "agency-lang/stdlib/index.js";
import { _realTarget } from "agency-lang/stdlib-lib/fs.js";
import { _speak, _download, _modelStatus, _validateSpeakArgs, _voices } from "./dist/src/agency.js";
import { z } from "agency-lang/zod";
import {
  RuntimeContext,
  Runner,
  setupFunction,
  claimFrameForScope,
  callHook,
  checkpointFor as __checkpoint_impl,
  getCheckpointFor as __getCheckpoint_impl,
  restoreFor as __restore_impl,
  _runFor as __runtime_run_impl,
  interrupt,
  isInterrupt,
  hasInterrupts,
  isDebugger,
  isRejected,
  isApproved,
  interruptWithHandlers,
  isPaused,
  respondToInterrupts as _respondToInterrupts,
  respondToInterruptsForServe as _respondToInterruptsForServe,
  resumeFromCheckpoint as _resumeFromCheckpoint,
  resumeCliFromCheckpoint as _resumeCliFromCheckpoint,
  rewindFrom as _rewindFrom,
  patchCheckpoint as _patchCheckpoint,
  runExportedFunction as _runExportedFunction,
  runExportedFunctionForServe as _runExportedFunctionForServe,
  runNodeForServe as _runNodeForServe,
  RunControlSignal,
  AgencyAbort,
  AbortedResult,
  isAborted,
  __registerGlobalsInit,
  __registerCallbacksInit,
  registerModuleFingerprint as __registerModuleFingerprint,
  runtimeFailure,
  isFailure,
  stampFailureBoundary,
  __tryCall,
  __eq,
  __paramSchema,
  __takeArgOverrides,
  AgencyFunction as __AgencyFunction,
  UNSET as __UNSET,
  __call,
  withChildRun as __withChildRun,
  functionRefReviver as __functionRefReviver,
  createLogger as __createLogger,
  defaultHost as __defaultHost,
  path
} from "agency-lang/runtime";
const __host = __defaultHost();
const __dirname = __host.system.moduleDir(import.meta.url);
const __sourceFile = path.join(__dirname, "index.agency");
const __globalCtx = new RuntimeContext({
  statelogConfig: {
    host: "",
    apiKey: __host.settings.read("STATELOG_API_KEY") || "",
    projectId: "",
    debugMode: false,
    observability: false
  },
  smoltalkDefaults: {
    apiKey: {
      openAi: __host.settings.read("OPENAI_API_KEY") || "",
      google: __host.settings.read("GEMINI_API_KEY") || "",
      anthropic: __host.settings.read("ANTHROPIC_API_KEY") || "",
      openRouter: __host.settings.read("OPENROUTER_API_KEY") || "",
      deepInfra: __host.settings.read("DEEPINFRA_API_KEY") || "",
      liteLlm: __host.settings.read("LITELLM_API_KEY") || "",
      openAiCompat: __host.settings.read("OPENAI_COMPAT_API_KEY") || "",
      groq: __host.settings.read("GROQ_API_KEY") || "",
      typesafe: __host.settings.read("TYPESAFE_API_KEY") || ""
    },
    baseUrl: {
      liteLlm: __host.settings.read("LITELLM_BASE_URL") || "",
      openAiCompat: __host.settings.read("OPENAI_COMPAT_BASE_URL") || ""
    },
    model: "gpt-5-mini",
    logLevel: "warn",
    provider: "openai-responses"
  },
  dirname: __dirname,
  host: __host,
  logLevel: "info",
  traceConfig: {
    program: "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency"
  }
});
const graph = __globalCtx.graph;
function approve(value) {
  return { type: "approve", value };
}
function reject(reason) {
  return { type: "reject", value: reason };
}
function propagate() {
  return { type: "propagate" };
}
function pass() {
  return { type: "pass" };
}
const respondToInterrupts = (interrupts, responses, opts) => _respondToInterrupts({ ctx: __globalCtx, interrupts, responses, overrides: opts?.overrides, edits: opts?.edits, at: opts?.at, metadata: opts?.metadata, callbacks: opts?.callbacks, abortSignal: opts?.abortSignal, pauseSignal: opts?.pauseSignal, invocation: opts?.invocation });
const resumeFromCheckpoint = (paused, opts) => _resumeFromCheckpoint({ ctx: __globalCtx, paused, edits: opts?.edits, metadata: opts?.metadata, callbacks: opts?.callbacks, abortSignal: opts?.abortSignal, pauseSignal: opts?.pauseSignal, invocation: opts?.invocation });
const rewindFrom = (checkpoint2, overrides, opts) => _rewindFrom({ ctx: __globalCtx, checkpoint: checkpoint2, overrides, edits: opts?.edits, at: opts?.at, metadata: opts?.metadata, callbacks: opts?.callbacks, invocation: opts?.invocation, abortSignal: opts?.abortSignal, pauseSignal: opts?.pauseSignal });
const __resumeFromCheckpoint = (checkpoint2, overrides, edits) => _resumeCliFromCheckpoint({ ctx: __globalCtx, checkpoint: checkpoint2, overrides, edits });
const patchCheckpoint = (checkpoint2, edits) => _patchCheckpoint(checkpoint2, edits, __globalCtx.host.settings);
const __invokeFunction = (fn, namedArgs) => _runExportedFunction({ ctx: __globalCtx, fn, namedArgs, initializeGlobals: __initializeGlobals });
const __invokeFunctionForServe = (fn, namedArgs, invocation) => _runExportedFunctionForServe({ ctx: __globalCtx, fn, namedArgs, invocation, initializeGlobals: __initializeGlobals });
const __invokeNodeForServe = (nodeName, data, invocation) => _runNodeForServe({ ctx: __globalCtx, nodeName, data, invocation, initializeGlobals: __initializeGlobals });
const __respondToInterruptsForServe = (interrupts, responses, opts) => _respondToInterruptsForServe({ ctx: __globalCtx, interrupts, responses, overrides: opts?.overrides, edits: opts?.edits, at: opts?.at, metadata: opts?.metadata, invocation: opts?.invocation, abortSignal: opts?.abortSignal, pauseSignal: opts?.pauseSignal });
const __setDebugger = (dbg) => {
  __globalCtx.debuggerState = dbg;
};
const __getDebugger = () => __globalCtx.debuggerState;
const __setTraceFile = (filePath) => {
  __globalCtx.traceConfig.traceFile = filePath;
};
const __setLLMClient = (client) => {
  __globalCtx.setLLMClient(client);
};
const __getCheckpoints = () => __globalCtx.checkpoints;
const __toolRegistry = __functionRefReviver.registry ??= {};
function __registerTool(value, _aliasName) {
  if (__AgencyFunction.isAgencyFunction(value)) {
    __toolRegistry[`${value.module}:${value.name}`] = value;
  }
}
const checkpoint = __AgencyFunction.create({ name: "checkpoint", module: "__runtime", fn: __checkpoint_impl, params: [], toolDefinition: null }, __toolRegistry);
const getCheckpoint = __AgencyFunction.create({ name: "getCheckpoint", module: "__runtime", fn: __getCheckpoint_impl, params: [{ name: "checkpointId", hasDefault: false, defaultValue: void 0, variadic: false }], toolDefinition: null }, __toolRegistry);
const restore = __AgencyFunction.create({ name: "restore", module: "__runtime", fn: __restore_impl, params: [{ name: "checkpointIdOrCheckpoint", hasDefault: false, defaultValue: void 0, variadic: false }, { name: "options", hasDefault: false, defaultValue: void 0, variadic: false }], toolDefinition: null }, __toolRegistry);
const _run = __AgencyFunction.create({ name: "_run", module: "__runtime", fn: __runtime_run_impl, params: [{ name: "compiled", hasDefault: false, defaultValue: void 0, variadic: false }, { name: "node", hasDefault: false, defaultValue: void 0, variadic: false }, { name: "args", hasDefault: false, defaultValue: void 0, variadic: false }, { name: "wallClock", hasDefault: false, defaultValue: void 0, variadic: false }, { name: "memory", hasDefault: false, defaultValue: void 0, variadic: false }, { name: "ipcPayload", hasDefault: false, defaultValue: void 0, variadic: false }, { name: "stdout", hasDefault: false, defaultValue: void 0, variadic: false }, { name: "configOverrides", hasDefault: false, defaultValue: void 0, variadic: false }, { name: "cwd", hasDefault: false, defaultValue: void 0, variadic: false }, { name: "maxDepth", hasDefault: false, defaultValue: void 0, variadic: false }], toolDefinition: null }, __toolRegistry);
function setLLMClient(client) {
  __globalCtx.setLLMClient(client);
}
function registerTools(tools) {
  for (const tool of tools) {
    if (__AgencyFunction.isAgencyFunction(tool)) {
      __toolRegistry[`${tool.module}:${tool.name}`] = tool;
    }
  }
}
__registerModuleFingerprint("../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency", "56674ee000483910235c1a768552faab32b90072885bd42bbc4938511c034a7f");
__registerTool(print);
__registerTool(printJSON);
__registerTool(input);
__registerTool(sleep);
__registerTool(saveDraft);
__registerTool(_guard);
__registerTool(_budgetOutcome);
__registerTool(_pairsOf);
__registerTool(_prepareFileFor);
__registerTool(read);
__registerTool(write);
__registerTool(writeBinary);
__registerTool(readBinary);
__registerTool(range);
__registerTool(callback);
__registerTool(map);
__registerTool(mapWithIndex);
__registerTool(filter);
__registerTool(exclude);
__registerTool(find);
__registerTool(findIndex);
__registerTool(reduce);
__registerTool(flatMap);
__registerTool(every);
__registerTool(some);
__registerTool(count);
__registerTool(sortBy);
__registerTool(unique);
__registerTool(groupBy);
__registerTool(flatten);
__registerTool(setAgentCwd);
__registerTool(getAgentCwd);
__registerTool(applyAgentCwd);
__registerTool(Call);
async function __initializeGlobals(__run) {
  const __ctx = __run.ctx;
  if (__ctx.globals.isInitialized("../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency")) {
    return;
  }
  __ctx.globals.markInitialized("../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency");
}
__registerGlobalsInit("../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency", __initializeGlobals);
async function __registerTopLevelCallbacks(__run) {
  const __ctx = __run.ctx;
}
__registerCallbacksInit("../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency", __registerTopLevelCallbacks);
__functionRefReviver.registry = __toolRegistry;
const Voice = z.object({ "id": z.string(), "name": z.string(), "language": z.string(), "gender": z.string(), "grade": z.string() });
async function __realOutput_impl(__run, outputFile) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
  const __step = __setupData.step;
  const __self = __setupData.self;
  const __activation = __self;
  const __ctx = __run.ctx;
  let __forked;
  let __functionCompleted = false;
  claimFrameForScope(__stack, "realOutput", "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency", __run.log);
  if (!__run.globals.isInitialized("../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency")) {
    await __initializeGlobals(__run);
  }
  let __funcStartTime = performance.now();
  __stack.args["outputFile"] = outputFile;
  const __overridden = __takeArgOverrides(__ctx, __stack, ["outputFile"]);
  if (__overridden !== void 0) {
    outputFile = __stack.args["outputFile"];
  }
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency", scopeName: "realOutput", stack: __run.stack, threads: __setupData.threads });
  let __resultCheckpointId = -1;
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run2) => {
      await runner.hook(0, __run2, async (__run3) => {
        __activation.__destructiveRan = __activation.__destructiveRan ?? false;
        await callHook(__run3, {
          name: "onFunctionStart",
          data: {
            functionName: "realOutput",
            args: {
              outputFile
            },
            moduleId: "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency"
          }
        });
      });
      await runner.ifElse(1, __run2, [
        {
          condition: async (__run3) => __eq(__stack.args.outputFile, ``),
          body: async (runner2, __run3) => {
            await runner2.step(0, __run3, async (runner3, __run4) => {
              __functionCompleted = true;
              runner3.halt(``);
              return;
            });
          }
        }
      ]);
      await runner.step(2, __run2, async (runner2, __run3) => {
        __stack.locals.real = await __tryCall(__run3.log, async () => await __call(__run3, _realTarget, {
          type: "positional",
          args: [__stack.args.outputFile]
        }), {
          checkpoint: __run3.ctx.getResultCheckpoint(),
          functionName: "realOutput",
          args: __stack.args
        });
        if (hasInterrupts(__stack.locals.real)) {
          runner2.halt(__stack.locals.real);
          return;
        }
        if (isAborted(__stack.locals.real)) {
          runner2.halt(__stack.locals.real.carryThrough(__run3.log, __stack, "realOutput"));
          return;
        }
      });
      await runner.step(3, __run2, async (runner2, __run3) => {
        __stack.locals.__hoist_0 = await isFailure(__stack.locals.real);
        if (hasInterrupts(__stack.locals.__hoist_0)) {
          runner2.halt(__stack.locals.__hoist_0);
          return;
        }
        if (isAborted(__stack.locals.__hoist_0)) {
          runner2.halt(__stack.locals.__hoist_0.carryThrough(__run3.log, __stack, "realOutput"));
          return;
        }
      });
      await runner.ifElse(4, __run2, [
        {
          condition: async (__run3) => __stack.locals.__hoist_0,
          body: async (runner2, __run3) => {
            await runner2.step(0, __run3, async (runner3, __run4) => {
              __stack.locals.why = __stack.locals.real.error;
            });
            await runner2.step(1, __run3, async (runner3, __run4) => {
              throw new Error(`${__stack.locals.why}`);
            });
          }
        }
      ]);
      await runner.step(5, __run2, async (runner2, __run3) => {
        __functionCompleted = true;
        runner2.halt(__stack.locals.real.value);
        return;
      });
    });
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false);
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
      throw __error;
    }
    if (__error instanceof AgencyAbort) {
      return AbortedResult.fromError(__run.log, __error, __stack, "realOutput");
    }
    {
      const __errMsg = __error instanceof Error ? __error.message : String(__error);
      const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
      const __log = __createLogger(__ctx.logLevel);
      __log.error("Function realOutput threw an exception (converted to Failure): " + __errMsg);
      if (__errStack) __log.error(__errStack);
      __run.log?.error?.({
        errorType: "runtimeError",
        message: __errMsg,
        functionName: "realOutput"
      });
    }
    return runtimeFailure(__error, {
      checkpoint: __run.ctx.getResultCheckpoint(),
      destructiveRan: __activation.__destructiveRan,
      functionName: "realOutput",
      args: __stack.args
    });
  } finally {
    __run.stack.release(__stack);
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "realOutput",
          timeTaken: performance.now() - __funcStartTime
        }
      });
    }
  }
}
const realOutput = __AgencyFunction.create({
  name: "realOutput",
  module: "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency",
  sourceFile: __sourceFile,
  fn: __realOutput_impl,
  params: [{
    name: "outputFile",
    hasDefault: false,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }],
  toolDefinition: {
    name: "realOutput",
    description: "No description provided.",
    schema: z.object({ "outputFile": z.string() })
  },
  exported: false
}, __toolRegistry);
async function __speak_impl(__run, text, outputFile = __UNSET, voice = __UNSET, model = __UNSET, speed = __UNSET, allowedPaths = __UNSET, format = __UNSET, modelsDir = __UNSET) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
  const __step = __setupData.step;
  const __self = __setupData.self;
  const __activation = __self;
  const __ctx = __run.ctx;
  let __forked;
  let __functionCompleted = false;
  claimFrameForScope(__stack, "speak", "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency", __run.log);
  if (!__run.globals.isInitialized("../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency")) {
    await __initializeGlobals(__run);
  }
  let __funcStartTime = performance.now();
  __stack.args["text"] = text;
  __stack.args["outputFile"] = outputFile === __UNSET ? `` : outputFile;
  __stack.args["voice"] = voice === __UNSET ? `af_heart` : voice;
  __stack.args["model"] = model === __UNSET ? `fp32` : model;
  __stack.args["speed"] = speed === __UNSET ? 1 : speed;
  __stack.args["allowedPaths"] = allowedPaths === __UNSET ? [] : allowedPaths;
  __stack.args["format"] = format === __UNSET ? `` : format;
  __stack.args["modelsDir"] = modelsDir === __UNSET ? null : modelsDir;
  const __overridden = __takeArgOverrides(__ctx, __stack, ["text", "outputFile", "voice", "model", "speed", "allowedPaths", "format", "modelsDir"]);
  if (__overridden !== void 0) {
    text = __stack.args["text"];
    outputFile = __stack.args["outputFile"];
    voice = __stack.args["voice"];
    model = __stack.args["model"];
    speed = __stack.args["speed"];
    allowedPaths = __stack.args["allowedPaths"];
    format = __stack.args["format"];
    modelsDir = __stack.args["modelsDir"];
  }
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency", scopeName: "speak", stack: __run.stack, threads: __setupData.threads });
  let __resultCheckpointId = -1;
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run2) => {
      await runner.hook(0, __run2, async (__run3) => {
        __activation.__destructiveRan = __activation.__destructiveRan ?? false;
        await callHook(__run3, {
          name: "onFunctionStart",
          data: {
            functionName: "speak",
            args: {
              text,
              outputFile,
              voice,
              model,
              speed,
              allowedPaths,
              format,
              modelsDir
            },
            moduleId: "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency"
          }
        });
      });
      await runner.step(1, __run2, async (runner2, __run3) => {
        __stack.locals.audioFormat = await __call(__run3, _validateSpeakArgs, {
          type: "positional",
          args: [__stack.args.text, __stack.args.outputFile, __stack.args.voice, __stack.args.model, __stack.args.speed, __stack.args.format]
        });
        if (hasInterrupts(__stack.locals.audioFormat)) {
          runner2.halt(__stack.locals.audioFormat);
          return;
        }
        if (isAborted(__stack.locals.audioFormat)) {
          runner2.halt(__stack.locals.audioFormat.carryThrough(__run3.log, __stack, "speak"));
          return;
        }
      });
      await runner.step(2, __run2, async (runner2, __run3) => {
        __stack.locals.status = await __call(__run3, _modelStatus, {
          type: "positional",
          args: [__stack.args.model, __stack.args.modelsDir]
        });
        if (hasInterrupts(__stack.locals.status)) {
          runner2.halt(__stack.locals.status);
          return;
        }
        if (isAborted(__stack.locals.status)) {
          runner2.halt(__stack.locals.status.carryThrough(__run3.log, __stack, "speak"));
          return;
        }
      });
      await runner.ifElse(3, __run2, [
        {
          condition: async (__run3) => __eq(__stack.locals.status.installed, false),
          body: async (runner2, __run3) => {
            await runner2.step(0, __run3, async (runner3, __run4) => {
              const __response = __run4.ctx.getInterruptResponse(__self.__interruptId_3_0);
              if (__response) {
                if (__response.type === "approve") {
                } else if (__response.type === "reject") {
                  runner3.halt(runtimeFailure(__response.value ?? "interrupt rejected", { rejected: true, checkpoint: __run4.ctx.getResultCheckpoint() }));
                  return;
                }
              } else {
                const __handlerResult = await interruptWithHandlers(__run4, "kokoro::download", `Download the Kokoro text-to-speech model?`, {
                  "model": __stack.args.model,
                  "sizeBytes": __stack.locals.status.sizeBytes,
                  "source": __stack.locals.status.source,
                  "dir": __stack.locals.status.dir
                }, "./../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency");
                if (isRejected(__handlerResult)) {
                  runner3.halt(runtimeFailure(__handlerResult.value ?? "interrupt rejected", { rejected: true, checkpoint: __run4.ctx.checkpoints.get(__resultCheckpointId) }));
                  return;
                }
                if (!isApproved(__handlerResult)) {
                  __self.__interruptId_3_0 = __handlerResult[0].interruptId;
                  const __checkpointId = __run4.ctx.checkpoints.create(__run4.stack, __ctx, { moduleId: "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency", scopeName: "speak", stepPath: "3.0" });
                  __handlerResult[0].checkpointId = __checkpointId;
                  __handlerResult[0].checkpoint = __run4.ctx.checkpoints.get(__checkpointId);
                  runner3.halt(__handlerResult);
                  return;
                }
              }
            });
            await runner2.step(1, __run3, async (runner3, __run4) => {
              const __funcResult = await __call(__run4, _download, {
                type: "positional",
                args: [__stack.args.model, __stack.args.modelsDir]
              });
              if (hasInterrupts(__funcResult)) {
                runner3.halt(__funcResult);
                return;
              }
              if (isAborted(__funcResult)) {
                runner3.halt(__funcResult.carryThrough(__run4.log, __stack, "speak"));
                return;
              }
            });
          }
        }
      ]);
      await runner.step(4, __run2, async (runner2, __run3) => {
        __stack.locals.out = await __call(__run3, realOutput, {
          type: "positional",
          args: [__stack.args.outputFile]
        });
        if (hasInterrupts(__stack.locals.out)) {
          runner2.halt(__stack.locals.out);
          return;
        }
        if (isAborted(__stack.locals.out)) {
          runner2.halt(__stack.locals.out.carryThrough(__run3.log, __stack, "speak"));
          return;
        }
      });
      await runner.step(5, __run2, async (runner2, __run3) => {
        const __response = __run3.ctx.getInterruptResponse(__self.__interruptId_5);
        if (__response) {
          if (__response.type === "approve") {
          } else if (__response.type === "reject") {
            runner2.halt(runtimeFailure(__response.value ?? "interrupt rejected", { rejected: true, checkpoint: __run3.ctx.getResultCheckpoint() }));
            return;
          }
        } else {
          const __handlerResult = await interruptWithHandlers(__run3, "kokoro::speak", `Allow Kokoro to write an audio file?`, {
            "textLength": __stack.args.text.length,
            "voice": __stack.args.voice,
            "outputFile": __stack.locals.out,
            "format": __stack.locals.audioFormat
          }, "./../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency");
          if (isRejected(__handlerResult)) {
            runner2.halt(runtimeFailure(__handlerResult.value ?? "interrupt rejected", { rejected: true, checkpoint: __run3.ctx.checkpoints.get(__resultCheckpointId) }));
            return;
          }
          if (!isApproved(__handlerResult)) {
            __self.__interruptId_5 = __handlerResult[0].interruptId;
            const __checkpointId = __run3.ctx.checkpoints.create(__run3.stack, __ctx, { moduleId: "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency", scopeName: "speak", stepPath: "5" });
            __handlerResult[0].checkpointId = __checkpointId;
            __handlerResult[0].checkpoint = __run3.ctx.checkpoints.get(__checkpointId);
            runner2.halt(__handlerResult);
            return;
          }
        }
      });
      await runner.step(6, __run2, async (runner2, __run3) => {
        __functionCompleted = true;
        runner2.halt(await __call(__run3, _speak, {
          type: "positional",
          args: [__stack.args.text, __stack.locals.out, __stack.args.voice, __stack.args.model, __stack.args.speed, __stack.args.allowedPaths, __stack.locals.audioFormat, __stack.args.modelsDir]
        }));
        return;
      });
    });
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false);
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
      throw __error;
    }
    if (__error instanceof AgencyAbort) {
      return AbortedResult.fromError(__run.log, __error, __stack, "speak");
    }
    {
      const __errMsg = __error instanceof Error ? __error.message : String(__error);
      const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
      const __log = __createLogger(__ctx.logLevel);
      __log.error("Function speak threw an exception (converted to Failure): " + __errMsg);
      if (__errStack) __log.error(__errStack);
      __run.log?.error?.({
        errorType: "runtimeError",
        message: __errMsg,
        functionName: "speak"
      });
    }
    return runtimeFailure(__error, {
      checkpoint: __run.ctx.getResultCheckpoint(),
      destructiveRan: __activation.__destructiveRan,
      functionName: "speak",
      args: __stack.args
    });
  } finally {
    __run.stack.release(__stack);
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "speak",
          timeTaken: performance.now() - __funcStartTime
        }
      });
    }
  }
}
const speak = __AgencyFunction.create({
  name: "speak",
  module: "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency",
  sourceFile: __sourceFile,
  fn: __speak_impl,
  params: [{
    name: "text",
    hasDefault: false,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "outputFile",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "voice",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "model",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "speed",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "allowedPaths",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "format",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "modelsDir",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }],
  toolDefinition: {
    name: "speak",
    description: `Speak text into an audio file. Returns the file path.`,
    schema: z.object({ "text": __paramSchema(z.string(), "The text to speak, at most 50,000 characters", null, false), "outputFile": __paramSchema(z.string(), "Where to write the file. Leave empty for a new temp file. An existing file is never overwritten.", '""', true), "voice": __paramSchema(z.string(), 'A voice id from voices(), such as "af_heart"', '"af_heart"', true), "model": __paramSchema(z.string(), '"fp32" or "q8"', '"fp32"', true), "speed": __paramSchema(z.number(), "Speaking speed, from 0.5 to 2", "1", true), "allowedPaths": __paramSchema(z.array(z.string()), "Directories that outputFile must be inside", "[]", true), "format": __paramSchema(z.string(), `"wav", "mp3", or "m4a". Leave empty to use the output file's extension, or wav when it has none.`, '""', true), "modelsDir": __paramSchema(z.union([z.string(), z.null()]), "Where models are kept. Leave null for the default.", "null", false) })
  },
  exported: true,
  returnSchema: () => z.string()
}, __toolRegistry);
async function __download_impl(__run, model = __UNSET, modelsDir = __UNSET) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
  const __step = __setupData.step;
  const __self = __setupData.self;
  const __activation = __self;
  const __ctx = __run.ctx;
  let __forked;
  let __functionCompleted = false;
  claimFrameForScope(__stack, "download", "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency", __run.log);
  if (!__run.globals.isInitialized("../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency")) {
    await __initializeGlobals(__run);
  }
  let __funcStartTime = performance.now();
  __stack.args["model"] = model === __UNSET ? `fp32` : model;
  __stack.args["modelsDir"] = modelsDir === __UNSET ? null : modelsDir;
  const __overridden = __takeArgOverrides(__ctx, __stack, ["model", "modelsDir"]);
  if (__overridden !== void 0) {
    model = __stack.args["model"];
    modelsDir = __stack.args["modelsDir"];
  }
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency", scopeName: "download", stack: __run.stack, threads: __setupData.threads });
  let __resultCheckpointId = -1;
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run2) => {
      await runner.hook(0, __run2, async (__run3) => {
        __activation.__destructiveRan = __activation.__destructiveRan ?? false;
        await callHook(__run3, {
          name: "onFunctionStart",
          data: {
            functionName: "download",
            args: {
              model,
              modelsDir
            },
            moduleId: "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency"
          }
        });
      });
      await runner.step(1, __run2, async (runner2, __run3) => {
        __stack.locals.status = await __call(__run3, _modelStatus, {
          type: "positional",
          args: [__stack.args.model, __stack.args.modelsDir]
        });
        if (hasInterrupts(__stack.locals.status)) {
          runner2.halt(__stack.locals.status);
          return;
        }
        if (isAborted(__stack.locals.status)) {
          runner2.halt(__stack.locals.status.carryThrough(__run3.log, __stack, "download"));
          return;
        }
      });
      await runner.ifElse(2, __run2, [
        {
          condition: async (__run3) => __stack.locals.status.installed,
          body: async (runner2, __run3) => {
            await runner2.step(0, __run3, async (runner3, __run4) => {
              __functionCompleted = true;
              runner3.halt(__stack.locals.status.dir);
              return;
            });
          }
        }
      ]);
      await runner.step(3, __run2, async (runner2, __run3) => {
        const __response = __run3.ctx.getInterruptResponse(__self.__interruptId_3);
        if (__response) {
          if (__response.type === "approve") {
          } else if (__response.type === "reject") {
            runner2.halt(runtimeFailure(__response.value ?? "interrupt rejected", { rejected: true, checkpoint: __run3.ctx.getResultCheckpoint() }));
            return;
          }
        } else {
          const __handlerResult = await interruptWithHandlers(__run3, "kokoro::download", `Download the Kokoro text-to-speech model?`, {
            "model": __stack.args.model,
            "sizeBytes": __stack.locals.status.sizeBytes,
            "source": __stack.locals.status.source,
            "dir": __stack.locals.status.dir
          }, "./../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency");
          if (isRejected(__handlerResult)) {
            runner2.halt(runtimeFailure(__handlerResult.value ?? "interrupt rejected", { rejected: true, checkpoint: __run3.ctx.checkpoints.get(__resultCheckpointId) }));
            return;
          }
          if (!isApproved(__handlerResult)) {
            __self.__interruptId_3 = __handlerResult[0].interruptId;
            const __checkpointId = __run3.ctx.checkpoints.create(__run3.stack, __ctx, { moduleId: "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency", scopeName: "download", stepPath: "3" });
            __handlerResult[0].checkpointId = __checkpointId;
            __handlerResult[0].checkpoint = __run3.ctx.checkpoints.get(__checkpointId);
            runner2.halt(__handlerResult);
            return;
          }
        }
      });
      await runner.step(4, __run2, async (runner2, __run3) => {
        const __funcResult = await __call(__run3, _download, {
          type: "positional",
          args: [__stack.args.model, __stack.args.modelsDir]
        });
        if (hasInterrupts(__funcResult)) {
          runner2.halt(__funcResult);
          return;
        }
        if (isAborted(__funcResult)) {
          runner2.halt(__funcResult.carryThrough(__run3.log, __stack, "download"));
          return;
        }
      });
      await runner.step(5, __run2, async (runner2, __run3) => {
        __functionCompleted = true;
        runner2.halt(__stack.locals.status.dir);
        return;
      });
    });
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false);
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
      throw __error;
    }
    if (__error instanceof AgencyAbort) {
      return AbortedResult.fromError(__run.log, __error, __stack, "download");
    }
    {
      const __errMsg = __error instanceof Error ? __error.message : String(__error);
      const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
      const __log = __createLogger(__ctx.logLevel);
      __log.error("Function download threw an exception (converted to Failure): " + __errMsg);
      if (__errStack) __log.error(__errStack);
      __run.log?.error?.({
        errorType: "runtimeError",
        message: __errMsg,
        functionName: "download"
      });
    }
    return runtimeFailure(__error, {
      checkpoint: __run.ctx.getResultCheckpoint(),
      destructiveRan: __activation.__destructiveRan,
      functionName: "download",
      args: __stack.args
    });
  } finally {
    __run.stack.release(__stack);
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "download",
          timeTaken: performance.now() - __funcStartTime
        }
      });
    }
  }
}
const download = __AgencyFunction.create({
  name: "download",
  module: "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency",
  sourceFile: __sourceFile,
  fn: __download_impl,
  params: [{
    name: "model",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "modelsDir",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }],
  toolDefinition: {
    name: "download",
    description: `Download a Kokoro text-to-speech model. Returns the directory it is in. Does nothing when it is already there.`,
    schema: z.object({ "model": __paramSchema(z.string(), '"fp32" (326 MB) or "q8" (92 MB)', '"fp32"', true), "modelsDir": __paramSchema(z.union([z.string(), z.null()]), "Where models are kept. Leave null for the default.", "null", false) })
  },
  exported: true,
  returnSchema: () => z.string()
}, __toolRegistry);
async function __voices_impl(__run) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
  const __step = __setupData.step;
  const __self = __setupData.self;
  const __activation = __self;
  const __ctx = __run.ctx;
  let __forked;
  let __functionCompleted = false;
  claimFrameForScope(__stack, "voices", "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency", __run.log);
  if (!__run.globals.isInitialized("../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency")) {
    await __initializeGlobals(__run);
  }
  let __funcStartTime = performance.now();
  __takeArgOverrides(__ctx, __stack, []);
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency", scopeName: "voices", stack: __run.stack, threads: __setupData.threads });
  let __resultCheckpointId = -1;
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run2) => {
      await runner.hook(0, __run2, async (__run3) => {
        __activation.__destructiveRan = __activation.__destructiveRan ?? false;
        await callHook(__run3, {
          name: "onFunctionStart",
          data: {
            functionName: "voices",
            args: {},
            moduleId: "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency"
          }
        });
      });
      await runner.step(1, __run2, async (runner2, __run3) => {
        __functionCompleted = true;
        runner2.halt(await __call(__run3, _voices, {
          type: "positional",
          args: []
        }));
        return;
      });
    });
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false);
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
      throw __error;
    }
    if (__error instanceof AgencyAbort) {
      return AbortedResult.fromError(__run.log, __error, __stack, "voices");
    }
    {
      const __errMsg = __error instanceof Error ? __error.message : String(__error);
      const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
      const __log = __createLogger(__ctx.logLevel);
      __log.error("Function voices threw an exception (converted to Failure): " + __errMsg);
      if (__errStack) __log.error(__errStack);
      __run.log?.error?.({
        errorType: "runtimeError",
        message: __errMsg,
        functionName: "voices"
      });
    }
    return runtimeFailure(__error, {
      checkpoint: __run.ctx.getResultCheckpoint(),
      destructiveRan: __activation.__destructiveRan,
      functionName: "voices",
      args: __stack.args
    });
  } finally {
    __run.stack.release(__stack);
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "voices",
          timeTaken: performance.now() - __funcStartTime
        }
      });
    }
  }
}
const voices = __AgencyFunction.create({
  name: "voices",
  module: "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency",
  sourceFile: __sourceFile,
  fn: __voices_impl,
  params: [],
  toolDefinition: {
    name: "voices",
    description: `List the Kokoro voices. Each voice has an id, name, language, gender, and a
  quality grade from A (best) to F.`,
    schema: z.object({})
  },
  exported: true,
  returnSchema: () => z.array(Voice)
}, __toolRegistry);
var stdin_default = graph;
const __sourceMap = { "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency:realOutput": { "1": { "line": 48, "col": 2 }, "2": { "line": 51, "col": 2 }, "3": { "line": 52, "col": 14 }, "4": { "line": 52, "col": 2 }, "5": { "line": 55, "col": 2 }, "1.0": { "line": 49, "col": 4 }, "4.0": { "line": 52, "col": 2 }, "4.1": { "line": 53, "col": 4 } }, "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency:speak": { "1": { "line": 91, "col": 2 }, "2": { "line": 92, "col": 2 }, "3": { "line": 93, "col": 2 }, "4": { "line": 102, "col": 2 }, "5": { "line": 103, "col": 2 }, "6": { "line": 109, "col": 2 }, "3.0": { "line": 94, "col": 4 }, "3.1": { "line": 100, "col": 4 } }, "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency:download": { "1": { "line": 124, "col": 2 }, "2": { "line": 125, "col": 2 }, "3": { "line": 128, "col": 2 }, "4": { "line": 134, "col": 2 }, "5": { "line": 135, "col": 2 }, "2.0": { "line": 126, "col": 4 } }, "../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency:voices": { "1": { "line": 143, "col": 2 } } };
export {
  __getCheckpoints,
  __getDebugger,
  __invokeFunction,
  __invokeFunctionForServe,
  __invokeNodeForServe,
  __respondToInterruptsForServe,
  __setDebugger,
  __setLLMClient,
  __setTraceFile,
  __sourceMap,
  __toolRegistry,
  approve,
  stdin_default as default,
  download,
  hasInterrupts,
  interrupt,
  isDebugger,
  isInterrupt,
  isPaused,
  patchCheckpoint,
  realOutput,
  reject,
  respondToInterrupts,
  resumeFromCheckpoint,
  rewindFrom,
  speak,
  voices
};
