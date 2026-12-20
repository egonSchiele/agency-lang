import { print, printJSON, input, sleep, saveDraft, _guard, _budgetOutcome, _pairsOf, _invokeOffered, _prepareFileFor, read, write, writeBinary, readBinary, range, callback, map, mapWithIndex, filter, exclude, find, findIndex, reduce, flatMap, every, some, count, sortBy, unique, groupBy, flatten, setAgentCwd, getAgentCwd, applyAgentCwd, Call } from "agency-lang/stdlib/index.js";
import { sendEmail as sendEmailImpl } from "./dist/src/email.js";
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
  __registerGlobalsInit,
  __registerCallbacksInit,
  registerModuleFingerprint as __registerModuleFingerprint,
  runtimeFailure,
  isFailure,
  stampFailureBoundary,
  __tryCall,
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
    model: "gpt-6-luna",
    logLevel: "warn",
    provider: "openai-responses"
  },
  dirname: __dirname,
  host: __host,
  logLevel: "info",
  traceConfig: {
    program: "index.agency"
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
__registerModuleFingerprint("index.agency", "bb989f1fa438ffd90e8914f38ebdd91fb784c29b683f97d5b7e44d8b63530990");
__registerTool(print);
__registerTool(printJSON);
__registerTool(input);
__registerTool(sleep);
__registerTool(saveDraft);
__registerTool(_guard);
__registerTool(_budgetOutcome);
__registerTool(_pairsOf);
__registerTool(_invokeOffered);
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
  if (__ctx.globals.isInitialized("index.agency")) {
    return;
  }
  __ctx.globals.markInitialized("index.agency");
}
__registerGlobalsInit("index.agency", __initializeGlobals);
async function __registerTopLevelCallbacks(__run) {
  const __ctx = __run.ctx;
}
__registerCallbacksInit("index.agency", __registerTopLevelCallbacks);
__functionRefReviver.registry = __toolRegistry;
async function __sendEmail_impl(__run, from, to, subject, html = __UNSET, text = __UNSET, cc = __UNSET, bcc = __UNSET, replyTo = __UNSET, host = __UNSET, port = __UNSET, secure = __UNSET, user = __UNSET, pass2 = __UNSET) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
  const __step = __setupData.step;
  const __self = __setupData.self;
  const __activation = __self;
  const __ctx = __run.ctx;
  let __forked;
  let __functionCompleted = false;
  claimFrameForScope(__stack, "sendEmail", "index.agency", __run.log);
  if (!__run.globals.isInitialized("index.agency")) {
    await __initializeGlobals(__run);
  }
  let __funcStartTime = performance.now();
  __stack.args["from"] = from;
  __stack.args["to"] = to;
  __stack.args["subject"] = subject;
  __stack.args["html"] = html === __UNSET ? `` : html;
  __stack.args["text"] = text === __UNSET ? `` : text;
  __stack.args["cc"] = cc === __UNSET ? `` : cc;
  __stack.args["bcc"] = bcc === __UNSET ? `` : bcc;
  __stack.args["replyTo"] = replyTo === __UNSET ? `` : replyTo;
  __stack.args["host"] = host === __UNSET ? `` : host;
  __stack.args["port"] = port === __UNSET ? 0 : port;
  __stack.args["secure"] = secure === __UNSET ? false : secure;
  __stack.args["user"] = user === __UNSET ? `` : user;
  __stack.args["pass"] = pass2 === __UNSET ? `` : pass2;
  const __overridden = __takeArgOverrides(__ctx, __stack, ["from", "to", "subject", "html", "text", "cc", "bcc", "replyTo", "host", "port", "secure", "user", "pass"]);
  if (__overridden !== void 0) {
    from = __stack.args["from"];
    to = __stack.args["to"];
    subject = __stack.args["subject"];
    html = __stack.args["html"];
    text = __stack.args["text"];
    cc = __stack.args["cc"];
    bcc = __stack.args["bcc"];
    replyTo = __stack.args["replyTo"];
    host = __stack.args["host"];
    port = __stack.args["port"];
    secure = __stack.args["secure"];
    user = __stack.args["user"];
    pass2 = __stack.args["pass"];
  }
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "index.agency", scopeName: "sendEmail", stack: __run.stack, threads: __setupData.threads });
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
            functionName: "sendEmail",
            args: {
              from,
              to,
              subject,
              html,
              text,
              cc,
              bcc,
              replyTo,
              host,
              port,
              secure,
              user,
              pass: pass2
            },
            moduleId: "index.agency"
          }
        });
      });
      await runner.step(1, __run2, async (runner2, __run3) => {
        __functionCompleted = true;
        runner2.halt(await __tryCall(__run3.log, async () => await __call(__run3, sendEmailImpl, {
          type: "positional",
          args: [{
            "from": __stack.args.from,
            "to": __stack.args.to,
            "subject": __stack.args.subject,
            "html": __stack.args.html,
            "text": __stack.args.text,
            "cc": __stack.args.cc,
            "bcc": __stack.args.bcc,
            "replyTo": __stack.args.replyTo
          }, {
            "host": __stack.args.host,
            "port": __stack.args.port,
            "user": __stack.args.user,
            "pass": __stack.args.pass
          }]
        }), {
          checkpoint: __run3.ctx.getResultCheckpoint(),
          functionName: "sendEmail",
          args: __stack.args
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
      return AbortedResult.fromError(__run.log, __error, __stack, "sendEmail");
    }
    {
      const __errMsg = __error instanceof Error ? __error.message : String(__error);
      const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
      const __log = __createLogger(__ctx.logLevel);
      __log.error("Function sendEmail threw an exception (converted to Failure): " + __errMsg);
      if (__errStack) __log.error(__errStack);
      __run.log?.error?.({
        errorType: "runtimeError",
        message: __errMsg,
        functionName: "sendEmail"
      });
    }
    return runtimeFailure(__error, {
      checkpoint: __run.ctx.getResultCheckpoint(),
      destructiveRan: __activation.__destructiveRan,
      functionName: "sendEmail",
      args: __stack.args
    });
  } finally {
    __run.stack.release(__stack);
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "sendEmail",
          timeTaken: performance.now() - __funcStartTime
        }
      });
    }
  }
}
const sendEmail = __AgencyFunction.create({
  name: "sendEmail",
  module: "index.agency",
  sourceFile: __sourceFile,
  fn: __sendEmail_impl,
  params: [{
    name: "from",
    hasDefault: false,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "to",
    hasDefault: false,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "subject",
    hasDefault: false,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "html",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "text",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "cc",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "bcc",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "replyTo",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "host",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "port",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "secure",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "user",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "pass",
    hasDefault: true,
    defaultValue: void 0,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }],
  toolDefinition: {
    name: "sendEmail",
    description: `Send an email via SMTP using Nodemailer. Works with any email provider (Gmail, Outlook, Yahoo, self-hosted, etc). Requires SMTP_HOST env var or pass host directly. Authentication (SMTP_USER/SMTP_PASS) is optional. Set port to 0 for auto-detection (default 587). Secure is auto-detected from port and SMTP_SECURE env var when not explicitly set.`,
    schema: z.object({ "from": z.string(), "to": z.string(), "subject": z.string(), "html": __paramSchema(z.string(), null, '""', true), "text": __paramSchema(z.string(), null, '""', true), "cc": __paramSchema(z.string(), null, '""', true), "bcc": __paramSchema(z.string(), null, '""', true), "replyTo": __paramSchema(z.string(), null, '""', true), "host": __paramSchema(z.string(), null, '""', true), "port": __paramSchema(z.number(), null, "0", true), "secure": __paramSchema(z.boolean(), null, "false", true), "user": __paramSchema(z.string(), null, '""', true), "pass": __paramSchema(z.string(), null, '""', true) })
  },
  exported: true,
  returnSchema: () => z.any()
}, __toolRegistry);
const __publicNodes = [];
var stdin_default = graph;
const __sourceMap = { "index.agency:sendEmail": { "1": { "line": 47, "col": 2 } } };
export {
  __getCheckpoints,
  __getDebugger,
  __invokeFunction,
  __invokeFunctionForServe,
  __invokeNodeForServe,
  __publicNodes,
  __respondToInterruptsForServe,
  __setDebugger,
  __setLLMClient,
  __setTraceFile,
  __sourceMap,
  __toolRegistry,
  approve,
  stdin_default as default,
  hasInterrupts,
  interrupt,
  isDebugger,
  isInterrupt,
  isPaused,
  patchCheckpoint,
  reject,
  respondToInterrupts,
  resumeFromCheckpoint,
  rewindFrom,
  sendEmail
};
