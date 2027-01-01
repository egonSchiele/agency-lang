/* eslint-disable max-lines -- legacy file slated for incremental refactor */
import { readAlwaysScope } from "../typeChecker/alwaysTag.js";
import { readCapabilities } from "../typeChecker/capabilitiesTag.js";
import { declaredName } from "../types/hole.js";
import { handlerFunctionBlock } from "../preprocessors/handlerDesugar.js";
import { printCodeLiteralBody } from "./agencyGenerator.js";
import { walkNodesArray } from "../utils/node.js";
import { holeNames } from "../utils/holes.js";
import { isLegalAtTopLevel } from "../utils/topLevel.js";
import { DIAGNOSTICS, renderMessage } from "../typeChecker/diagnostics.js";
import { hostReturnOf } from "../typeChecker/expectedFunctionReturn.js";
import {
  AgencyComment,
  AgencyNode,
  AgencyProgram,
  Assignment,
  BlockType,
  Expression,
  Keyword,
  Literal,
  NamedArgument,
  PromptSegment,
  FunctionScope,
  ScopeType,
  SplatExpression,
  TypeAlias,
  VariableNameLiteral,
  VariableType,
} from "../types.js";
import path from "path";
import { formatTypeHint, formatTypeHintTs } from "@/utils/formatType.js";
import {
  builtinFunctionName,
  BUILTIN_TOOLS,
  BUILTIN_VARIABLES,
  TYPES_THAT_DONT_TRIGGER_NEW_PART,
} from "@/config/config.js";
import type { SourceLocationOpts } from "@/runtime/state/checkpointStore.js";
import { BlockArgument } from "@/types/blockArgument.js";
import type { RebindParameters } from "@/types/rebindParameters.js";
import type { DecoratorCallField } from "@/types/decoratorCallField.js";
import { DebuggerStatement } from "@/types/debuggerStatement.js";
import { SchemaExpression } from "@/types/schemaExpression.js";
import { TypeTestExpression } from "@/types/pattern.js";
import { CastExpression } from "@/types/castExpression.js";
import { UNWRAP_REACHED_CODEGEN } from "@/types/access.js";
import { CoarseKind } from "@/runtime/typeTest.js";
import { expressionToString } from "@/utils/node.js";
import { liftParamDocs } from "@/utils/paramDocs.js";
import { getStdlibDir, toCompiledImportPath } from "../importPaths.js";
import * as renderImports from "../templates/backends/typescriptGenerator/imports.js";
import * as renderInterruptAssignment from "../templates/backends/typescriptGenerator/interruptAssignment.js";
import * as renderInterruptReturn from "../templates/backends/typescriptGenerator/interruptReturn.js";
import * as renderBlockSetup from "../templates/backends/typescriptGenerator/blockSetup.js";
import * as renderForkBlockSetup from "../templates/backends/typescriptGenerator/forkBlockSetup.js";
import * as renderBuiltinToolRegistration from "../templates/backends/typescriptGenerator/builtinToolRegistration.js";
import * as renderFunctionCatchFailure from "../templates/backends/typescriptGenerator/functionCatchFailure.js";

import { AgencyConfig, DEFAULT_MODEL, DEFAULT_PROVIDER, defaultRoute } from "@/config/config.js";
import { parseDurationMs } from "@/duration.js";
import {
  BinOpArgument,
  BinOpExpression,
  MUTATING_OPERATORS,
  Operator,
  PRECEDENCE,
  PREFIX_OPS,
} from "@/types/binop.js";
import { MessageThread } from "@/types/messageThread.js";
import { walkNodes } from "@/utils/node.js";
import { blockOwnsName, loopVarNames } from "@/utils/loopVariables.js";
import { isAsyncFlagged } from "@/types/asyncCall.js";
import { AccessChainElement, ValueAccess } from "../types/access.js";
import { AgencyArray, AgencyObject, AgencyObjectKV } from "../types/dataStructures.js";
import { ForLoop } from "../types/forLoop.js";
import { TryExpression } from "../types/tryExpression.js";
import {
  FunctionCall,
  FunctionDefinition,
  FunctionMarkers,
  FunctionParameter,
  markerKeywordsOf,
} from "../types/function.js";
import { GraphNodeDefinition } from "../types/graphNode.js";
import { HandleBlock } from "../types/handleBlock.js";
import { WithModifier } from "../types/withModifier.js";
import { IfElse } from "../types/ifElse.js";
import { ImportNodeStatement, ImportStatement } from "../types/importStatement.js";
import { MatchBlock, MatchBlockCase } from "../types/matchBlock.js";
import { MatchYield } from "../types/matchYield.js";
import { matchValName, isMatchValName } from "../matchVal.js";
import { ReturnStatement } from "../types/returnStatement.js";
import { GotoStatement } from "../types/gotoStatement.js";
import { WhileLoop } from "../types/whileLoop.js";
import { NewExpression } from "../types/newExpression.js";
import { InterruptStatement } from "../types/interruptStatement.js";
import { moduleIdToOrigin } from "../runtime/origin.js";
import { OFFERED_CALL_NODE } from "../runtime/blockNames.js";
import { PROVIDER_KEY_VARIABLES } from "../runtime/llmClient.js";
import { escape } from "../utils.js";
import { mergeConfig } from "../config/merge.js";
import { generateBuiltinHelpers, mapFunctionName } from "./typescriptGenerator/builtins.js";
import {
  DEFAULT_SCHEMA,
  mapTypeToValidationSchema,
  pulledAliasRefersToItself,
} from "./typescriptGenerator/typeToZodSchema.js";
import {
  buildValidationDescriptor,
  hasAnyValidateTag,
  typeRunsValidators,
  hasAliasValidate,
} from "./typescriptGenerator/validationDescriptor.js";
import { tagArgToTs } from "./typescriptGenerator/tagArgToTs.js";
import { resolveTypeDeep, safeResolveType } from "../typeChecker/assignability.js";
import {
  constantBindings,
  docStringRefusals,
  docStringWithConstants,
} from "../typeChecker/docStringConstants.js";
import type { ValueArgBindings } from "../typeChecker/valueParamSubstitution.js";
import {
  containsFunction,
  containsRegex,
  isAnyType,
  isFunctionTyped,
  paramAcceptsFailure,
} from "../typeChecker/utils.js";
import { rejectValueParamCycle } from "./valueParamCycle.js";
import { HOST_FUNCTION_CALLS, OBJECT_REST_FN } from "../constants.js";

import { $, ts } from "../ir/builders.js";

/** Tier 1 mapping for type patterns: which coarse runtime check a typeHint
 *  compiles to, or null for the schema (Tier 2) path. See the type-patterns
 *  spec, "Tier 1: coarse runtime types". */
function coarseKindFor(typeHint: VariableType): CoarseKind | null {
  if (typeHint.type === "primitiveType") {
    if (
      typeHint.value === "string" ||
      typeHint.value === "number" ||
      typeHint.value === "boolean" ||
      typeHint.value === "null" ||
      typeHint.value === "object"
    ) {
      return typeHint.value;
    }
    return null;
  }
  if (
    typeHint.type === "arrayType" &&
    typeHint.elementType.type === "primitiveType" &&
    typeHint.elementType.value === "any"
  ) {
    return "array";
  }
  return null;
}
import { frameRecordCode, printTs } from "../ir/prettyPrint.js";
import type { TsNode, TsObjectEntry, TsParam, TsTemplatePart } from "../ir/tsIR.js";
import { collectAliasNames, type CompilationUnit } from "../compilationUnit.js";
import type { Splice } from "../types/splice.js";
import { calleeName } from "../compiler/splice/calleeName.js";
import { SourceMapBuilder } from "./sourceMap.js";
import { nodeWrapperParams } from "./typescriptBuilder/nodeWrapperParams.js";
import { ScopeManager } from "./typescriptBuilder/scopeManager.js";
import { StepPathTracker } from "./typescriptBuilder/stepPathTracker.js";
import { NameClassifier } from "./typescriptBuilder/nameClassifier.js";
import { functionContainsDestructiveBlock } from "./functionContainsDestructiveBlock.js";

/** The markers a def's AgencyFunction carries. Destructive is derived: the
 *  raw `destructive def` marker OR a `destructive { }` region in the body.
 *  (The entry flip / `inDestructiveFunction` still key on the raw marker
 *  alone, so a contains-region-only function does not commit at entry.) */
function toolMarkersOf(node: FunctionDefinition): FunctionMarkers {
  const destructive = !!node.markers?.destructive || functionContainsDestructiveBlock(node.body);
  return { ...node.markers, destructive };
}
import { DestructiveTracking } from "./typescriptBuilder/destructiveTracking.js";
import { flattenedElseIf } from "./typescriptBuilder/elseIfChain.js";
import {
  FinalizeCodegen,
  type CompiledScopeFinalize,
} from "./typescriptBuilder/finalizeCodegen.js";
import { PipeChainEmitter } from "./typescriptBuilder/pipeChainEmitter.js";
import { AssignmentEmitter, type AssignmentTarget } from "./typescriptBuilder/assignmentEmitter.js";
import { ValueTags, type CompiledValue, type TagLocation } from "./typescriptBuilder/valueTags.js";
import {
  assembleSections,
  displayModuleId,
  partitionProgram,
} from "./typescriptBuilder/sectionAssembler.js";
import { resolveNamedArgs } from "./typescriptBuilder/namedArgsResolver.js";

const DEFAULT_PROMPT_NAME = "__promptVar";

/** Where the reply of an `llm()` call goes when the program assigns it to
 *  nothing, as in `return llm("hi")`. */
/** What a call compiles to (`TypeScriptBuilder.callKind`). */
type CallKind =
  | "fork"
  | "failure"
  | "throw"
  | "emit"
  | "objectRest"
  | "llm"
  | "graphNode"
  | "host"
  | "direct"
  | "dispatch";

/** A value that is new, and so has no tags. */
function untagged(value: TsNode): CompiledValue {
  return { get: [], value, tags: null };
}

function promptTarget(scope: ScopeType): AssignmentTarget {
  return { scope, variableName: DEFAULT_PROMPT_NAME };
}

/** Maps Agency compound-assignment operators to their underlying binary
 *  operator. Used to lower `foo <op>= rhs` into a get/set pair when `foo`
 *  is a global, since globals can't appear on the LHS of an assignment.
 *  Covers every compound operator the parser recognizes. */
const COMPOUND_ASSIGN_TO_BINARY: Record<string, string> = {
  "+=": "+",
  "-=": "-",
  "*=": "*",
  "/=": "/",
  "??=": "??",
  "||=": "||",
  "&&=": "&&",
};

/** Runner IR node kinds that already manage their own step counter/path and
 *  must NOT be wrapped inside a runnerStep by processBodyAsParts. */
const COMPOUND_RUNNER_KINDS: ReadonlySet<TsNode["kind"]> = new Set([
  "runnerHandle",
  "runnerHookStep",
  "runnerIfElse",
  "runnerLoop",
  "runnerWhileLoop",
  "runnerThread",
]);

/** The statement types that `processStatement` turns into one of the
 *  COMPOUND_RUNNER_KINDS (outside a handler body, where they become plain
 *  nodes). `processBodyAsParts` consults this BEFORE processing a statement,
 *  to decide whether a destructive pre-flip needs a step of its own, and
 *  throws after processing if the two sets disagree. */
const COMPOUND_STATEMENT_TYPES: AgencyNode["type"][] = [
  "handleBlock",
  "withModifier",
  "ifElse",
  "forLoop",
  "whileLoop",
  "matchBlock",
  "messageThread",
];

/** A parameter the function checks at entry: declared with `!` and given a
 *  type to check against. The checks table, the preamble store, and the
 *  step-0 names list all have to agree on this set, and `__checkParams`
 *  throws when they do not, so it is decided in one place. */
/** A default as a tool's schema shows it. A string keeps its quotes, so an
 *  empty one reads `Default: ""` and not as a label with nothing after it. */
function defaultLabel(value: Expression): string {
  const text = expressionToString(value);
  return value.type === "string" || value.type === "multiLineString" ? JSON.stringify(text) : text;
}

function isCheckedParam(param: FunctionParameter): boolean {
  return param.validated === true && param.typeHint !== undefined;
}

/** The `invocation` a node wrapper hands to `runNode`: the InvocationOptions
 *  the caller passed, read from the wrapper's hidden aliases
 *  (`nodeWrapperParams`). */
function invocationFromWrapperOptions(): TsNode {
  return ts.obj({
    config: ts.id("__invocationConfig"),
    traceId: ts.id("__invocationTraceId"),
    policy: ts.id("__invocationPolicy"),
    host: ts.id("__invocationHost"),
    inputOverride: ts.id("__invocationInputOverride"),
    logFile: ts.id("__invocationLogFile"),
    hostConfig: ts.id("__invocationHostConfig"),
    onJobStarted: ts.id("__invocationOnJobStarted"),
  });
}

/** A stdlib module compiles with no import closure, so the list of
 *  required host functions would miss what it imports. The stdlib declares
 *  none. See docs/dev/language/expected-functions.md. */
function refuseExpectedFunctionInStdlib(info: CompilationUnit): void {
  if (info.fromFile === undefined) {
    return;
  }
  const insideStdlib = !path.relative(getStdlibDir(), info.fromFile).startsWith("..");
  if (!insideStdlib) {
    return;
  }
  const declared = Object.values(info.functionDefinitions).find(
    (definition) => definition.markers?.expected === true,
  );
  if (declared !== undefined) {
    throw new Error(
      `The standard library cannot declare an expected function, and ${info.fromFile} declares '${declaredName(declared.functionName)}'.`,
    );
  }
}

export class TypeScriptBuilder {
  // Output assembly
  private generatedStatements: TsNode[] = [];
  /** One `__registerAlwaysScope(...)` per effect declaration with an
   *  `@always` tag. */
  private alwaysScopeRegistrations: TsNode[] = [];
  private generatedTypeAliases: TsNode[] = [];
  /**
   * TypeAlias AST nodes whose declaration has been hoisted to the
   * containing function/node's outer scope (so it's visible to every
   * runner.step closure). When processNode sees one of these inside a
   * body, it returns ts.empty() to avoid a redeclaration.
   */
  private hoistedTypeAliasNodes: Set<TypeAlias> = new Set();

  // Import tracking
  private importStatements: TsNode[] = [];
  private toolRegistrations: TsNode[] = [];

  // Function tracking
  private functionsUsed: Set<string> = new Set();

  // Scope management, step-path bookkeeping, and name classification
  // (extracted to helpers).
  private scopes: ScopeManager;
  private steps: StepPathTracker = new StepPathTracker();
  private names: NameClassifier;
  private tracking: DestructiveTracking;
  private pipes: PipeChainEmitter;
  private assigns: AssignmentEmitter;
  private tags: ValueTags;
  private finalize: FinalizeCodegen;

  // Config
  private agencyConfig: AgencyConfig = {};

  // Graph topology tracking
  private adjacentNodes: Record<string, string[]> = {};
  private currentAdjacentNodes: string[] = [];
  private isInsideGraphNode: boolean = false;

  // Threading & control flow
  /** The names that mean a `for` loop's variable at the point being
   *  compiled. Read it through `isLoopVar`. */
  private loopVars: string[] = [];
  /** Where the tags of each `for` loop variable in scope are kept. */
  private loopVarTags: Record<string, { container: string; key: string }> = {};
  private insideHandlerBody: boolean = false;
  // Handler bodies emit all their statements into a single arrow-function
  // scope (unlike node/function bodies, where each statement is wrapped in
  // its own substep block). A fixed `__funcResult` temp name therefore
  // collides when a handler body has multiple statement-level interrupt
  // checks. This counter gives each one a unique name.
  private handlerFuncResultCounter: number = 0;
  private insideGlobalInit: boolean = false;
  // Gives each plain-mode (handler) for-loop unique names for its normalization
  // temps, so nested loops in the same block don't collide.
  private plainForLoopCounter: number = 0;
  // Set while emitting the body of a plain-mode (handler) match EXPRESSION,
  // whose arms are wrapped in an async IIFE. Inside it, a `matchYield` compiles
  // to a real `return <value>` (exiting the IIFE) instead of the stepped
  // `runner.exitMatch`, so the handler never touches the `_matchExit` flag.
  //
  // INVARIANT: this must be true ONLY where a `return` lands directly in the
  // IIFE. Today that holds because (a) `matchYield` nodes exist only inside
  // expression-match regions, every one of which routes through
  // `processMatchExpressionPlain` in a handler, and (b) the builder never
  // switches OUT of plain mode within the IIFE — it does not reset
  // `insideHandlerBody` anywhere except at block boundaries, where
  // `compileBlockBody()` resets THIS flag too. Both flags must always be
  // reset together — otherwise a stepped match inside a block in a plain arm
  // would emit a bare `return` inside a step callback (value discarded,
  // `_matchExit` never set: a silent wrong answer).
  private insidePlainMatchExpr: boolean = false;

  private _sourceMapBuilder: SourceMapBuilder = new SourceMapBuilder();

  private compilationUnit: CompilationUnit;
  private moduleId: string;
  private outputFile: string | undefined;
  private configDir: string | undefined;
  /**
   * Optional per-module init plan + cross-module alias resolver produced
   * by `compileClosure`. When present, drives:
   *   - the order of local static/global assignments (topsort-ordered
   *     rather than source-ordered), and
   *   - the per-phase `await __awaitStaticInit(...)` /
   *     `__awaitGlobalsInit(...)` prelude emitted in this module's
   *     init functions, and
   *   - the PR-1 trap message: `__readStatic` is called with the
   *     SOURCE moduleId of an imported binding, not the placeholder
   *     "<unknown module>" used before.
   *
   * When absent (callers that haven't migrated to compileClosure, or
   * single-file unit tests), codegen falls back to source order and
   * omits the cross-module awaits — the lazy per-function
   * `isInitialized` guards plus the runtime trap remain the safety net.
   */
  private initPlan?: {
    registryModuleId: string;
    staticLocalOrder: string[];
    staticAwaitModules: { localImport: string; sourceModuleId: string }[];
    globalLocalOrder: string[];
    globalAwaitModules: { localImport: string; sourceModuleId: string }[];
    resolveImportedName: (
      localName: string,
    ) => { sourceModuleId: string; sourceName: string } | null;
  };

  /**
   * @param config - Agency compiler configuration (model defaults, logging, etc.)
   * @param info - Pre-collected program metadata (function definitions, graph nodes, imports, type hints)
   * @param moduleId - Unique identifier for this module (e.g., "foo.agency"), used to
   *   namespace global variables in the GlobalStore so that different modules' globals
   *   don't collide. Must be consistent between the defining module and any importers.
   * @param outputFile - Absolute path of the file the generated code is
   *   written to and loaded from. The module records its source file as a
   *   path from here. Leave it out for code that loads from somewhere else,
   *   which then records none. It is also the base for import paths when
   *   the unit has no `fromFile`.
   * @param initPlan - Optional per-module init plan + resolver from
   *   `compileClosure`. See the field docstring above.
   * @param configDir - Absolute path of the folder the config was loaded
   *   from. A `sandbox.trustedModules` entry is relative to it.
   */
  constructor(
    config: AgencyConfig | undefined,
    info: CompilationUnit,
    moduleId: string,
    outputFile?: string,
    initPlan?: TypeScriptBuilder["initPlan"],
    configDir?: string,
  ) {
    this.agencyConfig = mergeConfig(this.configDefaults(), config || {});
    this.compilationUnit = info;
    refuseExpectedFunctionInStdlib(info);
    this.scopes = new ScopeManager(info);
    this.names = new NameClassifier(info);
    this.tracking = new DestructiveTracking(this.names, info);
    this.pipes = new PipeChainEmitter({
      processNode: (n) => this.processNode(n),
      processValueAccess: (n) => this.processValueAccess(n),
      buildAssignmentLhs: (scope, varName, accessChain) =>
        this.assigns.lhs(scope, varName, accessChain),
      buildStateConfig: () => this.buildStateConfig(),
      compileValue: (n) => this.compileValue(n),
      targetLocation: (target) => this.tags.targetLocation(target),
      zodSchemaFor: (t) => this.zodSchemaFor(t),
      scopes: this.scopes,
    });
    this.tags = new ValueTags({
      processNode: (n) => this.processNode(n),
      processAssignTarget: (n) => this.processAssignTarget(n),
      variableLocation: (variable) => this.variableLocation(variable),
      targetVariableLocation: (target) =>
        this.isLoopVar(target.variableName)
          ? null
          : this.frameLocation(target.scope!, target.variableName, target.blockDepth ?? 0),
      targetPrefix: (target, chain) =>
        this.assigns.lhs(target.scope!, target.variableName, chain, target.blockDepth ?? 0),
    });
    this.assigns = new AssignmentEmitter({
      moduleId,
      processNode: (n) => this.processNode(n),
      buildCallDescriptor: (call) => this.buildCallDescriptor(call),
      buildStateConfig: () => this.buildStateConfig(),
      resolveBlockFrameVar: (blockDepth: number) => this.scopes.blockFrameVar(blockDepth),
      tags: () => this.tags,
      isLoopVar: (name: string) => this.isLoopVar(name),
      statementTemp: (name: string) => this.statementTemp(name),
    });
    this.finalize = new FinalizeCodegen(this.scopes, moduleId, (body, stepBase) =>
      this.processBodyAsParts(body, stepBase),
    );
    this.moduleId = moduleId;
    this.outputFile = outputFile;
    this.configDir = configDir;
    this.initPlan = initPlan;
  }

  private configDefaults(): Partial<AgencyConfig> {
    return {
      maxToolCallRounds: 10,
      // Top-level threshold for runtime subsystem loggers.
      // Distinct from `client.logLevel` which is the
      // smoltalk-internal one. "info" matches the existing
      // no-debug-by-default behavior — users opt in via agency.json.
      logLevel: "info",
      // No log host or client.statelog here: remote logging happens only
      // when a config names a host and a project id.
      // No defaultModel here: the smoltalk-fields builder applies the
      // built-in model and provider together only when neither is
      // configured, which a merged default would hide.
      client: {
        logLevel: "warn",
      },
      typechecker: {
        enabled: true,
        strict: true,
        undefinedFunctions: "warn",
        undefinedVariables: "warn",
        strictMemberAccess: "error",
        matchExhaustiveness: "error",
        definiteReturns: "error",
      },
    };
  }

  /** Convert a TsNode to string (for use in template-based methods) */
  private str(node: TsNode): string {
    return printTs(node);
  }

  // ------- Lookup helpers -------

  /** Returns the template opts for checkpoint creation (moduleId, scopeName, stepPath as JSON-quoted strings). */
  private checkpointOpts(): Record<"moduleId" | "scopeName" | "stepPath", string> {
    return {
      moduleId: JSON.stringify(this.moduleId),
      scopeName: JSON.stringify(this.scopes.currentName()),
      stepPath: JSON.stringify(this.steps.joined()),
    };
  }

  /** Generate a TsNode for `hasInterrupts(x)` */
  private interruptCheck(expr: TsNode): TsNode {
    return ts.call(ts.id("hasInterrupts"), [expr]);
  }

  /** Generate a raw string for `hasInterrupts(x)` */
  private interruptCheckRaw(exprStr: string): TsNode {
    return ts.raw(`hasInterrupts(${exprStr})`);
  }

  private agencyFileToDefaultImportName(agencyFile: string): string {
    return `__graph_${agencyFile.replace(".agency", "").replace(/[^a-zA-Z0-9_]/g, "_")}`;
  }

  // ------- BinOp precedence helpers -------

  private needsParensLeft(child: BinOpArgument, parentOp: Operator): boolean {
    if (child.type !== "binOpExpression") return false;
    // For right-associative ops like **, (2 ** 3) ** 4 needs parens on the left.
    // JS also refuses a bare prefix operator there: `-x ** 2` is a syntax
    // error, so it must print as `(-x) ** 2`.
    if (parentOp === "**") {
      return (
        PREFIX_OPS.includes(child.operator) || PRECEDENCE[child.operator] <= PRECEDENCE[parentOp]
      );
    }
    return PRECEDENCE[child.operator] < PRECEDENCE[parentOp];
  }

  private needsParensRight(child: BinOpArgument, parentOp: Operator): boolean {
    if (child.type !== "binOpExpression") return false;
    return PRECEDENCE[child.operator] <= PRECEDENCE[parentOp];
  }

  // ------- Main entry point -------

  build(program: AgencyProgram, moduleFingerprint?: { moduleId: string; hash: string }): TsNode {
    // A template is not a program. Refuse before generating anything, and
    // name every unfilled hole — not just the first one met — so the
    // message tells the user the full fill they owe.
    const unfilled = holeNames(program.nodes);
    if (unfilled.length > 0) {
      const rendered = renderMessage(DIAGNOSTICS.unfilledHoles.message, {
        names: unfilled.map((name) => `#${name}`).join(", "),
      });
      throw new Error(`${DIAGNOSTICS.unfilledHoles.code}: ${rendered}`);
    }

    // Same reasoning as the refusal above: refuse before generating
    // anything. A control-flow node routed into __initializeGlobals throws
    // from inside the step machinery, with no location to report. The type
    // checker reports this properly (AG3017); this is the guarantee that no
    // codegen path can reach the crash without it.
    const illegal = program.nodes.filter((node) => !isLegalAtTopLevel(node));
    if (illegal.length > 0) {
      const message = renderMessage(DIAGNOSTICS.topLevelStatementNotAllowed.message, {
        kind: illegal.map((node) => node.type).join(", "),
      });
      throw new Error(`${DIAGNOSTICS.topLevelStatementNotAllowed.code}: ${message}`);
    }

    // The same guarantee for docstrings: the compile paths report these
    // with a location, and no codegen path can go on without the check.
    const docStringErrors = docStringRefusals(program.nodes);
    if (docStringErrors.length > 0) {
      throw new Error(docStringErrors.map((error) => `${error.code}: ${error.message}`).join("\n"));
    }
    this.docStringConstants = constantBindings(program.nodes);

    // A tripwire. The async lowering (asyncDesugar.ts) turns every
    // `async f()` into a parallel block and clears the flag, and the type
    // checker refuses `async` everywhere the lowering cannot take it. A
    // flagged call here would compile as a plain call, silently dropping
    // the overlap, so refuse it. `isAsyncFlagged` names every node kind
    // the parser can flag.
    for (const { node } of walkNodes(program.nodes)) {
      if (isAsyncFlagged(node)) {
        throw new Error(
          "An `async` call reached codegen; the async lowering should have removed it. This is a toolchain bug.",
        );
      }
    }

    // A tripwire. Expansion removes every splice before codegen, so one
    // reaching here means a compile path skipped expandSplices, and every
    // compile path must run it. Without this the symptom is a raw "Unhandled
    // Agency node type" stack trace that says nothing about the real mistake.
    const unexpanded = [...walkNodesArray(program.nodes)].filter(
      (visit) => visit.node.type === "splice",
    );
    if (unexpanded.length > 0) {
      const named = unexpanded
        .map((visit) => calleeName(visit.node as Splice))
        .filter((name): name is string => name !== null);
      const which =
        named.length > 0 ? ` (generator${named.length > 1 ? "s" : ""}: ${named.join(", ")})` : "";
      throw new Error(
        `Internal error: a compile-time splice \`$( ... )\`${which} reached code ` +
          "generation. Splice expansion did not run on this compile path: " +
          "expandSplices should have replaced it. See docs/dev/language/splices.md for " +
          "the paths that must call it.",
      );
    }

    // Plain top-level aliases in source order — the basis for the derived
    // pending-alias computation (see pendingAliasesFor). Captured once;
    // partitionProgram keeps top-level declarations in source order, so
    // source offsets are a faithful oracle for const-initialization order.
    this.aliasEmissionOrder = program.nodes
      .filter((n): n is TypeAlias => n.type === "typeAlias" && !n.typeParams && !n.valueParams)
      .map((n) => ({ name: n.aliasName, start: n.loc?.start ?? 0 }));

    // Generate tool registry (empty — AgencyFunction.create() populates it)
    this.generatedStatements.push(this.generateToolRegistry());

    // Sort program nodes into static-init / global-init / top-level buckets.
    // When an InitPlan is available, partition emits local assignments in
    // topsort order instead of source order; otherwise falls back to
    // source order (legacy path).
    const partition = partitionProgram(program, {
      processNode: (n) => this.processNode(n),
      processNodeInGlobalInit: (n) => this.processNodeInGlobalInit(n),
      compileValueInGlobalInit: (n, position) => this.compileValueInGlobalInit(n, position),
      secretCallInGlobalInit: (n) => this.secretCallInGlobalInit(n),
      tags: this.tags,
      buildHandlerArrow: (h) => this.buildHandlerArrow(h),
      isTopLevelDeclaration: (n) => this.names.isTopLevelDeclaration(n),
      moduleId: this.moduleId,
      staticOrder: this.initPlan?.staticLocalOrder,
      globalOrder: this.initPlan?.globalLocalOrder,
    });
    this.generatedStatements.push(...partition.topLevelStatements);

    return assembleSections({
      moduleId: this.moduleId,
      preprocess: this.preprocess(),
      importStatements: this.importStatements,
      generatedImports: this.generateImports(),
      generatedBuiltins: this.generateBuiltins(),
      toolRegistrations: this.toolRegistrations,
      typeAliases: this.generatedTypeAliases,
      staticVarNames: partition.staticVarNames,
      exportedStaticVarNames: partition.exportedStaticVarNames,
      staticInitStatements: partition.staticInitStatements,
      globalInitStatements: partition.globalInitStatements,
      topLevelCallbackStatements: partition.topLevelCallbackStatements,
      secretRestoreStatements: partition.secretRestoreStatements,
      generatedStatements: this.generatedStatements,
      alwaysScopeRegistrations: this.alwaysScopeRegistrations,
      postprocess: this.postprocess(),
      sourceMapJson: JSON.stringify(this._sourceMapBuilder.build()),
      staticAwaitModules: this.initPlan?.staticAwaitModules,
      globalAwaitModules: this.initPlan?.globalAwaitModules,
      registryModuleId: this.initPlan?.registryModuleId,
      staticLocalOrder: this.initPlan?.staticLocalOrder,
      globalLocalOrder: this.initPlan?.globalLocalOrder,
      moduleFingerprint,
    });
  }

  // ------- Node dispatch -------

  /** Process a function call argument, unwrapping NamedArgument and SplatExpression. */
  private processCallArg(arg: Expression | SplatExpression | NamedArgument): TsNode {
    if (arg.type === "namedArgument") {
      return this.processNode(arg.value as AgencyNode);
    }
    if (arg.type === "splat") {
      return ts.spread(this.processNode(arg.value as AgencyNode));
    }
    return this.processNode(arg as AgencyNode);
  }

  /** Process resolved arguments into TsNodes, tracking function usage. */
  private processResolvedArgs(args: (Expression | SplatExpression)[]): TsNode[] {
    return args.map((arg) => {
      // `fork`/`race` carrying a block is a CALL, not a function
      // reference, and its lowering lives in processForkCall (reached
      // via processNode -> processFunctionCall). The "functionArg"
      // path below treats a functionCall argument as a reference and
      // emits `__call(fork, ...)`, where `fork` is an undefined
      // identifier - the ReferenceError this guard prevents. The
      // presence of a block is the same discriminator
      // processFunctionCall keys on, so a bare `map(xs, double)`
      // reference is unaffected.
      if (
        arg.type === "functionCall" &&
        (arg.functionName === "fork" || arg.functionName === "race") &&
        arg.block
      ) {
        return this.processCallArg(arg);
      }
      if (arg.type === "functionCall") {
        this.functionsUsed.add(arg.functionName);
        return this.generateFunctionCallExpression(arg as FunctionCall, "functionArg");
      } else {
        return this.processCallArg(arg);
      }
    });
  }

  /**
   * Adjust call-site arguments to match the function's parameter list:
   * 1. Pad omitted optional args (those with defaults) with null
   * 2. Wrap extra args into an array for variadic params
   */

  private processNode(node: AgencyNode): TsNode {
    switch (node.type) {
      case "markDestructiveRan":
        // Synthetic flip from an inlined `destructive { }` region. It writes
        // the enclosing function's activation, so a region inside a block
        // argument counts for the function (docs/dev/language/destructive-regions.md).
        return this.tracking.markDestructiveRan();
      case "rebindParameters":
        return this.processRebindParameters(node);
      case "decoratorCallField":
        return this.processDecoratorCallField(node);
      case "typeAlias":
        if (this.hoistedTypeAliasNodes.has(node)) return ts.empty();
        return this.processTypeAlias(node);
      case "effectDeclaration": {
        // The payload type is compile-time only. What a declaration
        // contributes at runtime is its @always scope, one registration at
        // module JS-load. The typechecker already validated the tag.
        const { fields } = readAlwaysScope(node.tags);
        if (fields.length > 0) {
          this.alwaysScopeRegistrations.push(
            ts.raw(
              `__registerAlwaysScope(${JSON.stringify(node.effect)}, ${JSON.stringify(fields)});`,
            ),
          );
        }
        return ts.empty();
      }
      case "assignment":
        return this.processAssignment(node);
      case "function":
        return this.processFunctionDefinition(node);
      case "functionCall":
        return this.processFunctionCall(node);
      case "valueAccess":
        return this.processValueAccess(node);
      case "comment":
        return this.processComment(node);
      case "multiLineComment":
        return ts.empty();
      case "matchBlock":
        return this.insideHandlerBody
          ? this.processPlainBranching(node)
          : this.processMatchBlockWithSteps(node);
      case "number":
      case "unitLiteral":
      case "multiLineString":
      case "string":
      case "variableName":
      case "boolean":
      case "null":
        return this.generateLiteral(node);
      case "returnStatement":
        return this.processReturnStatement(node);
      case "matchYield":
        return this.processMatchYield(node);
      case "gotoStatement":
        return this.processGotoStatement(node);
      case "agencyArray":
        return this.processAgencyArray(node);
      case "agencyObject":
        return this.processAgencyObject(node);
      case "graphNode":
        return this.processGraphNode(node);
      case "importStatement":
        this.importStatements.push(this.processImportStatement(node));
        return ts.empty();
      case "importNodeStatement":
        this.importStatements.push(this.processImportNodeStatement(node));
        return ts.empty();
      case "forLoop":
        return this.insideHandlerBody
          ? this.processBlockPlain(node)
          : this.processForLoopWithSteps(node);
      case "whileLoop":
        return this.insideHandlerBody
          ? this.processBlockPlain(node)
          : this.processWhileLoopWithSteps(node);
      case "ifElse":
        return this.insideHandlerBody
          ? this.processPlainBranching(node)
          : this.processIfElseWithSteps(node);
      case "newLine":
        return ts.empty();
      case "rawCode":
        return ts.raw(node.value);
      case "messageThread":
        return this.processMessageThread(node);
      case "handleBlock":
        return this.processHandleBlockWithSteps(node);
      case "withModifier":
        return this.processWithModifier(node);
      case "skill":
        return ts.empty();
      case "binOpExpression":
        return this.processBinOpExpression(node);
      case "keyword":
        return this.processKeyword(node);
      case "debuggerStatement":
        return this.processDebuggerStatement(node);
      case "tryExpression":
        return this.processTryExpression(node);
      case "newExpression":
        return this.processNewExpression(node);
      case "schemaExpression":
        return this.processSchemaExpression(node);
      case "typeTestExpression":
        return this.processTypeTestExpression(node);
      case "castExpression":
        return this.processCastExpression(node);
      case "interruptStatement":
        return this.processInterruptStatement(node);
      case "regex":
        return ts.raw(`/${node.pattern}/${node.flags}`);
      case "blockArgument":
        return this.processBlockAsExpression(node);
      case "codeLiteral": {
        // The literal evaluates to an ordinary Code value, reconstructed
        // at runtime from its canonical printed body through the same
        // per-kind parse the compiler ran (see __codeLiteral). Embedding
        // printed source reuses the Code-serializes-as-source decision —
        // no second representation. printCodeLiteralBody is the SAME
        // text the formatter shows between the brackets.
        const body = printCodeLiteralBody(node);
        return ts.raw(`__codeLiteral(${JSON.stringify(body)}, ${JSON.stringify(node.kind)})`);
      }
      case "hole":
        // Unreachable in a correct build: the pre-pass in build() refuses
        // any program containing holes. Reaching here is a bug in that
        // pre-pass, not a user error.
        throw new Error(
          `Internal error: hole #${node.name} reached codegen; the unfilled-holes pre-pass should have refused this program.`,
        );
      default:
        throw new Error(`Unhandled Agency node type: ${(node as any).type}`);
    }
  }

  private processKeyword(node: Keyword): TsNode {
    // Inside a handler body or not inside a stepped loop: emit bare keyword
    const loopSubKey = this.steps.currentLoopKey();
    if (this.insideHandlerBody || loopSubKey === undefined) {
      return node.value === "break" ? ts.break() : ts.continue();
    }

    // Inside a runner loop: use runner.breakLoop() / runner.continueLoop()
    // and return from the callback. The runner handles iteration cleanup.
    const method = node.value === "break" ? "breakLoop" : "continueLoop";
    return ts.statements([ts.methodCall(ts.id("runner"), method), ts.raw("return")]);
  }

  // ------- Type system (side effects only) -------

  /**
   * Walk a function/node body and collect every typeAlias declaration
   * that belongs to this body's scope. Used to hoist body-local type
   * aliases up to the enclosing function/node's outer scope so the
   * generated zod schemas are visible to every runner.step closure.
   *
   * Delegates body recursion to `walkNodes` so any new body-bearing
   * AST node (thread, parallelBlock, seqBlock, …) is automatically
   * handled. Aliases nested inside a function/graphNode/class method
   * are skipped — those defs hoist their own aliases when their bodies
   * are built.
   */
  private collectBodyTypeAliases(body: AgencyNode[]): TypeAlias[] {
    const collected: TypeAlias[] = [];
    for (const { node, ancestors } of walkNodes(body)) {
      if (node.type !== "typeAlias") continue;
      const inNestedDef = ancestors.some((a) => a.type === "function" || a.type === "graphNode");
      if (inNestedDef) continue;
      collected.push(node);
    }
    return collected;
  }

  /**
   * Hoist body-local type aliases. Returns the generated TS declarations
   * (to be inserted at the top of the enclosing function/node body) and
   * marks each AST node so processNode skips its in-body emission.
   *
   * Coalesces duplicates by alias name: if the same name appears in
   * multiple branches/blocks, only the first declaration is emitted to
   * avoid redeclaration errors at the function scope. (The Agency
   * typechecker is responsible for diagnosing genuine name collisions.)
   */
  private hoistBodyTypeAliases(body: AgencyNode[]): TsNode[] {
    const aliases = this.collectBodyTypeAliases(body);
    const out: TsNode[] = [];
    const seen = new Set<string>();
    for (const alias of aliases) {
      this.hoistedTypeAliasNodes.add(alias);
      if (seen.has(alias.aliasName)) continue;
      seen.add(alias.aliasName);
      out.push(this.processTypeAlias(alias));
    }
    return out;
  }

  private processTypeAlias(node: TypeAlias): TsNode {
    if (node.valueParams) {
      rejectValueParamCycle(node, this.scopes.visibleTypeAliasesFull());
    }
    // Generic aliases (type Container<T> = ...) can't be turned into a single
    // zod schema because the body references type parameters that have no
    // runtime value. Usages like `Container<number>` are normalized away by
    // resolveTypeDeep before the zod mapper sees them.
    //
    // For exported aliases we still emit a runtime *stub* (`undefined`) so
    // that another module's `import { Container } from "./a.agency"` resolves
    // at runtime. Concrete uses on the importer side have already been
    // resolved away at codegen, so the imported symbol is never actually
    // consulted as a schema value.
    if (node.typeParams && node.typeParams.length > 0) {
      if (!node.exported) return ts.empty();
      return ts.raw(`export const ${node.aliasName} = undefined;`);
    }
    // Value-parameterized aliases have no single schema — every use-site
    // depends on the value args. For a VALIDATED one we emit a descriptor
    // FACTORY here, in the alias's own module, so the validators it
    // references stay in scope (exactly like a bare alias's
    // `__agency_descriptor`). Use sites call `AliasName(args)` (see
    // validationDescriptor.ts). A NON-validated value-param alias has no
    // validators to leak, so it keeps emitting nothing and its schema is
    // inlined at the use site.
    if (node.valueParams && node.valueParams.length > 0) {
      const vpAliasesFull = this.scopes.visibleTypeAliasesFull();
      const vpAliasedWithTags: VariableType = node.tags
        ? {
            ...node.aliasedType,
            tags: [...(node.aliasedType.tags ?? []), ...node.tags],
          }
        : node.aliasedType;
      if (!hasAnyValidateTag(vpAliasedWithTags, vpAliasesFull)) {
        return ts.empty();
      }
      // Build the descriptor from the UNRESOLVED body. Unlike the bare-alias
      // path we must NOT `resolveTypeDeep` here: the body legitimately
      // contains this alias's own value-param identifiers (and, for a
      // forwarding alias, a reference to another value-param alias). Deep
      // resolution eagerly substitutes those, which both (a) trips
      // `applyValueArgs`'s unsubstituted-param guard when a forwarded name
      // collides with the inner param name, and (b) inlines the inner
      // alias's validators into THIS factory — re-introducing the
      // cross-module leak this feature exists to remove. Leaving the body
      // intact lets `buildValidationDescriptor` emit a nested factory CALL
      // for any value-param reference (validators resolve in their own
      // module); the schema strings still substitute identifiers locally.
      // Value-param factories HOIST but their bodies execute when called —
      // possibly from a load-time descriptor initializer ANYWHERE in the
      // module, so no source position bounds which aliases are safe. Treat
      // every module alias as pending: z.lazy is always safe and only
      // costs indirection.
      const vpDescriptor = buildValidationDescriptor(
        vpAliasedWithTags,
        this.scopes.visibleTypeAliases(),
        vpAliasesFull,
        this.pendingAliasesFor(undefined),
      );
      // Bake value-param DEFAULTS into the factory signature so an omitted
      // use-site arg (e.g. `Age()!` or bare `Age!`) resolves the same default
      // the old inline path got via `applyValueArgs` (which fills
      // `bindings[p.name] = p.default`). Without this, `function Age(low)`
      // called as `Age()` leaves `low` undefined and
      // `min.partial({ n: undefined })` silently mis-validates.
      const vpFnParams: TsParam[] = node.valueParams.map((p) =>
        p.default !== undefined
          ? { name: p.name, defaultValue: ts.raw(tagArgToTs(p.default)) }
          : { name: p.name },
      );
      return ts.functionDecl(node.aliasName, vpFnParams, ts.statements([ts.return(vpDescriptor)]), {
        export: node.exported,
      });
    }
    const exportPrefix = node.exported ? "export " : "";
    // Thread alias-level @validate / @jsonSchema tags onto the body type so
    // appendMeta (in typeToZodSchema) attaches the `.meta(...)` chain to the
    // top-level alias schema. Without this, alias-level annotations would
    // never reach the codegen since only use-site `VariableType.tags` are
    // consulted; alias-level tags live on the `TypeAlias` node itself.
    const aliasedWithTags: VariableType = node.tags
      ? {
          ...node.aliasedType,
          tags: [...(node.aliasedType.tags ?? []), ...node.tags],
        }
      : node.aliasedType;
    // `type Loop = Loop` (directly or via `type A = B` + `type B = A`) has
    // no base case: its lazy schema would recurse at first parse, and its
    // validation descriptors would chain ref -> ref forever. TS rejects the
    // shape too. Resolve the alias CHAIN with safeResolveType — its
    // in-progress guard leaves genuinely circular chains as a nominal ref,
    // while a legitimate alias-of-alias (`type Point = Coords`) resolves
    // through to the referenced body. An unknown alias also stays nominal
    // but has no registry entry: fall through to the regular
    // undefined-alias diagnostic instead of a misleading circularity error.
    if (node.aliasedType.type === "typeAliasVariable") {
      const aliasesFull = this.scopes.visibleTypeAliasesFull();
      const chainEnd = safeResolveType(node.aliasedType, aliasesFull);
      if (chainEnd.type === "typeAliasVariable" && aliasesFull[chainEnd.aliasName]) {
        throw new Error(
          `Type alias '${node.aliasName}' circularly references itself with no structure. Give it an object, array, or union shape.`,
        );
      }
    }
    const zodSchema = this.zodSchemaFor(aliasedWithTags, this.pendingAliasesFor(node.loc?.start));
    const stmts: TsNode[] = [
      ts.raw(`${exportPrefix}const ${node.aliasName} = ${zodSchema};`),
      ts.raw(`${exportPrefix}type ${node.aliasName} = z.infer<typeof ${node.aliasName}>;`),
    ];
    // If the alias body carries any `@validate(...)` annotation, attach a
    // descriptor to the schema const so use-site `Foo!` validations can
    // pick it up without re-importing the validator identifiers themselves
    // (those are in scope here, not in the consumer module).
    const aliasesFull = this.scopes.visibleTypeAliasesFull();
    if (hasAnyValidateTag(aliasedWithTags, aliasesFull)) {
      const resolved = resolveTypeDeep(aliasedWithTags, aliasesFull);
      const descriptor = buildValidationDescriptor(
        resolved,
        this.scopes.visibleTypeAliases(),
        aliasesFull,
        this.pendingAliasesFor(node.loc?.start),
      );
      // `(Foo as any).__agency_descriptor = ...` — keeps the runtime metadata
      // co-located with the schema and avoids exporting/importing a second
      // symbol. Cast to `any` because Zod's typings don't know about us.
      stmts.push(
        ts.assign(ts.prop(ts.raw(`(${node.aliasName} as any)`), "__agency_descriptor"), descriptor),
      );
    }
    return ts.statements(stmts);
  }

  /**
   * Build a zod validation schema string for a VariableType taken from user
   * source. Deep-resolves user-defined generic aliases first so that uses
   * like `Container<number>` become a concrete object/array/etc. before the
   * (alias-unaware) zod mapper runs.
   */
  private zodSchemaFor(t: VariableType, pendingAliases?: Set<string>): string {
    const aliasesFull = this.scopes.visibleTypeAliasesFull();
    const resolved = resolveTypeDeep(t, aliasesFull);
    return mapTypeToValidationSchema(
      resolved,
      this.scopes.visibleTypeAliases(),
      aliasesFull,
      pendingAliases,
    );
  }

  /** See build() — plain top-level aliases in source order. */
  private aliasEmissionOrder: { name: string; start: number }[] = [];

  /** The file's constants a docstring can interpolate. Set once in build(). */
  private docStringConstants: ValueArgBindings = {};

  /**
   * Aliases whose schema const is NOT yet initialized when module-load
   * code originating at source offset `start` runs: every plain top-level
   * alias declared at-or-after that offset. A PURE derivation from the
   * program captured in build() — no mutable emitted-set to keep in sync.
   * Generic/value-param aliases never emit consts (inlined / hoisted
   * factory functions) and function-body aliases initialize at call time,
   * so neither is listed. `start` undefined treats ALL listed aliases as
   * pending — z.lazy is always safe; over-inclusion only costs
   * indirection.
   */
  private pendingAliasesFor(start: number | undefined): Set<string> {
    if (start === undefined) {
      return new Set(this.aliasEmissionOrder.map((a) => a.name));
    }
    return new Set(this.aliasEmissionOrder.filter((a) => a.start >= start).map((a) => a.name));
  }

  /**
   * Build the validation expression for a `!` site. If the resolved type
   * carries no `@validate(...)` tag anywhere, return the existing
   * `__validateType(value, schema)` call (zero behavior change). Otherwise
   * return `await __validateChainRecursive(__run, value, <descriptor>)`,
   * which runs Zod parse + the validator chain at each level.
   */
  private validateExpr(t: VariableType, value: TsNode): TsNode {
    const check = this.validationFor(t);
    return check.kind === "schema"
      ? ts.validateType(value, check.schema)
      : ts.validateChainRecursive(value, check.descriptor);
  }

  /** `__schemaCheck(() => <zod schema>)` or `__descriptorCheck(() => <descriptor>)`
   *  for a `!` parameter of type `t`: the same choice `validateExpr` makes,
   *  as a check the parameter table keeps. */
  private paramCheckValidate(t: VariableType): TsNode {
    const check = this.validationFor(t);
    return check.kind === "schema"
      ? ts.call(ts.id("__schemaCheck"), [ts.arrowFn([], check.schema)])
      : ts.call(ts.id("__descriptorCheck"), [ts.arrowFn([], check.descriptor)]);
  }

  /** The one decision behind every `!` site, whether a checked cast or a
   *  parameter: a type that reaches no `@validate(...)` tag is checked by
   *  a zod schema alone, and a type that does is walked with a descriptor
   *  that runs zod and the validator chain at each level. The two emitters
   *  above only differ in how they wrap the result. */
  private validationFor(
    t: VariableType,
  ): { kind: "schema"; schema: TsNode } | { kind: "descriptor"; descriptor: TsNode } {
    const aliasesFull = this.scopes.visibleTypeAliasesFull();
    const resolved = resolveTypeDeep(t, aliasesFull);
    const aliases = this.scopes.visibleTypeAliases();
    if (!typeRunsValidators(t, aliasesFull)) {
      const zodSchema = mapTypeToValidationSchema(resolved, aliases, aliasesFull);
      return { kind: "schema", schema: ts.raw(zodSchema) };
    }
    return {
      kind: "descriptor",
      descriptor: buildValidationDescriptor(resolved, aliases, aliasesFull),
    };
  }

  // ------- Proper IR node methods -------

  private processComment(node: AgencyComment): TsNode {
    return ts.comment(node.content);
  }

  private processDecoratorCallField(node: DecoratorCallField): TsNode {
    if (node.field === "id") {
      return ts.str(`${this.moduleId}:${node.functionName}`);
    }
    const context = ts.prop(ts.runtime.run, "ctx");
    return ts.call(ts.prop(context, "hasToolContext"), [ts.runtime.run]);
  }

  private processAgencyObject(node: AgencyObject): TsNode {
    return this.tags.literal(node, this.plainLiteral(node));
  }

  private processAgencyArray(node: AgencyArray): TsNode {
    return this.tags.literal(node, this.plainLiteral(node));
  }

  /** A record or list literal with nothing around it. The literals nested
   *  in it are plain too: the one wrapper `ValueTags.literal` puts around
   *  the outermost literal tags the fields of all of them. */
  private plainLiteral(node: AgencyObject | AgencyArray): TsNode {
    const value = (inner: Expression): TsNode =>
      inner.type === "agencyObject" || inner.type === "agencyArray"
        ? this.plainLiteral(inner)
        : this.processNode(inner);
    if (node.type === "agencyArray") {
      return ts.arr(
        node.items.map((item) =>
          item.type === "splat" ? ts.spread(this.processNode(item.value)) : value(item),
        ),
      );
    }
    const entries = node.entries.map((entry): TsObjectEntry => {
      if ("type" in entry && entry.type === "splat") {
        return ts.setSpread(this.processNode(entry.value));
      }
      const kv = entry as AgencyObjectKV;
      if (kv.computedKey) {
        return ts.setComputed(this.processNode(kv.computedKey), value(kv.value));
      }
      const keyCode = kv.key.replace(/"/g, '\\"');
      return ts.set(`"${keyCode}"`, value(kv.value));
    });
    return ts.obj(entries);
  }

  private generateLiteral(literal: Literal): TsNode {
    switch (literal.type) {
      case "number":
        return ts.num(parseFloat(literal.value));
      case "unitLiteral":
        return ts.num(literal.canonicalValue);
      case "string":
        return this.generateStringLiteralNode(literal.segments);
      case "multiLineString":
        return this.generateStringLiteralNode(literal.segments);
      case "variableName": {
        const importedOrUnknownScope = literal.scope === "imported" || !literal.scope;
        // A builtin name (e.g. `color`) is only the *fallback* meaning of the
        // identifier. A real binding — a parameter, local, etc. — with a
        // resolved scope shadows it, exactly like in any lexically-scoped
        // language. Without this guard a parameter named `color` compiles to a
        // bare JS identifier instead of `__stack.args.color`, so its default
        // value (and any value restored on resume) is silently lost: the body
        // reads the undefaulted local while the default lands in the stack
        // slot. See issue #453.
        const isBuiltinVar = BUILTIN_VARIABLES.includes(literal.value) && importedOrUnknownScope;
        const isLoopVar = this.isLoopVar(literal.value);
        if (importedOrUnknownScope || isBuiltinVar || isLoopVar) {
          // Agency imports may resolve to a `static const` in the source
          // module, whose value is `__UNINIT_STATIC` until its initializer
          // has run. Wrap reads in `__readStatic` so an early access
          // throws a clear error instead of silently propagating the
          // sentinel (which would surface as a confusing JS engine error
          // like "Cannot convert a Symbol value to a string"). For
          // non-static agency imports (functions, nodes) the wrap is a
          // no-op because the binding never equals the sentinel. JS
          // imports, builtins, and loop vars are not wrapped — they're
          // never statics. Compiler-emitted boilerplate (e.g.
          // `__registerTool(name)`) builds its source with `ts.raw`, not
          // through this case, so it is unaffected.
          //
          // `scope === "imported"` is mutually exclusive with builtin
          // and loop-var names at the source level, so we only need to
          // check the import side.
          if (literal.scope === "imported" && this.names.isAgencyImport(literal.value)) {
            // Thread the SOURCE module path through to the trap message
            // when we know it (always, when compileClosure built our
            // InitPlan). Without the plan, the empty string falls back
            // to the runtime trap's "<unknown module>" placeholder —
            // less helpful but never silently wrong. The plan's id is an
            // absolute path, so print it relative to the folder the
            // compiler runs in, as the registry calls do. An absolute
            // path would put the build machine's folders in the output.
            const sourceModuleId =
              this.initPlan?.resolveImportedName(literal.value)?.sourceModuleId ?? "";
            return ts.call(ts.id("__readStatic"), [
              ts.id(literal.value),
              ts.str(literal.value),
              ts.str(displayModuleId(sourceModuleId)),
            ]);
          }
          // Synthetic match-expression result temps (`__matchval_<id>`) are
          // written by `runner.exitMatch(id, value)` into
          // `runner.frame.locals.__matchval_<id>`, but
          // pattern lowering emits the *read* as a plain `variableName` with
          // no declaration, so scope resolution leaves it unresolved and it
          // would otherwise compile to a bare, undeclared JS identifier.
          // Resolve it to the same frame-local accessor `exitMatch` writes to
          // so the consumer (`const x = match(...)` / `return match(...)`)
          // sees the value. A user cannot declare a variable by this name:
          // the parser refuses every `__` name (`lib/reservedNames.ts`).
          if (!isBuiltinVar && !isLoopVar && isMatchValName(literal.value)) {
            // A `match` expression with no matching arm (and no `_`) never
            // writes `__matchval_<id>`, so the read is `undefined`. Normalize
            // to Agency's single nothing-value, `null`. This one read site is
            // the chokepoint for every match-result path (stepped no-arm and
            // the plain-mode IIFE that returns `undefined`). See #409.
            return ts.call(ts.id("__nn"), [
              ts.scopedVar(literal.value, this.matchValFrameScope(), this.moduleId),
            ]);
          }
          return ts.id(literal.value);
        }
        const blockFrameVar =
          literal.scope === "block" || literal.scope === "blockArgs"
            ? this.scopes.blockFrameVar(literal.blockDepth ?? 0)
            : undefined;
        return ts.scopedVar(literal.value, literal.scope!, this.moduleId, blockFrameVar);
      }
      case "boolean":
        return ts.bool(literal.value);
      case "null":
        return ts.id("null");
    }
  }

  private generateStringLiteralNode(segments: PromptSegment[]): TsNode {
    const parts: TsTemplatePart[] = [];

    for (const segment of segments) {
      if (segment.type === "text") {
        // Pass raw text — the templateLit printer (prettyPrint.ts) handles
        // all template-literal escaping (\, `, ${). Escaping here would
        // cause the printer to escape our escapes, producing broken output
        // (e.g. a literal `\\\`` instead of `\``).
        const text = segment.value;
        if (parts.length > 0 && parts[parts.length - 1].expr) {
          // Previous part had an expr; start a new part for this text
          parts.push({ text });
        } else if (parts.length > 0) {
          // Previous part is text-only, append to it
          parts[parts.length - 1].text += text;
        } else {
          parts.push({ text });
        }
      } else {
        // Interpolation segment
        const exprNode = this.processNode(segment.expression);
        if (parts.length > 0 && !parts[parts.length - 1].expr) {
          // Previous part is text-only, add expr to it
          parts[parts.length - 1].expr = exprNode;
        } else {
          parts.push({ text: "", expr: exprNode });
        }
      }
    }

    return ts.template(parts);
  }

  private processValueAccess(
    node: ValueAccess,
    asLValue = false,
    // For a chain that ends in a call: that call gives `[value, tags]`.
    lastCallWithTags = false,
  ): TsNode {
    let result = this.processNode(node.base);
    // If the base is a function call, await it before accessing properties/methods
    // on the result. Without this, chaining like getGreeting().trim() would call
    // .trim() on the Promise instead of the resolved value.
    if (node.base.type === "functionCall" && node.chain.length > 0) {
      result = ts.raw(`(${this.str(ts.await(result))})`);
    } else if (
      node.chain.length > 0 &&
      node.base.type !== "functionCall" &&
      node.base.type !== "variableName" &&
      node.base.type !== "valueAccess"
    ) {
      // For any non-trivial base (binOp, tryExpression, newExpression,
      // unary, object/array literals, etc.) wrap in parens before
      // applying the chain so `.foo` / `[i]` / `.method()` bind to the
      // whole base expression.
      result = ts.raw(`(${this.str(result)})`);
    }
    for (const element of node.chain) {
      switch (element.kind) {
        case "property":
          result = ts.prop(result, element.name);
          break;
        case "index":
          result = ts.index(result, this.processNode(element.index));
          break;
        case "slice": {
          const args: TsNode[] = [];
          if (element.start) {
            args.push(this.processNode(element.start));
            if (element.end) args.push(this.processNode(element.end));
          } else if (element.end) {
            args.push(ts.raw("0"));
            args.push(this.processNode(element.end));
          }
          result = ts.call(ts.prop(result, "slice"), args);
          break;
        }
        case "methodCall": {
          const fnCall = element.functionCall;
          const descriptor = this.buildCallDescriptor(fnCall);
          const isLast = element === node.chain[node.chain.length - 1];
          result = this.awaitChainCall(
            ts.runtimeMethodCall({
              receiver: result,
              name: fnCall.functionName,
              descriptor,
              withTags: isLast && lastCallWithTags,
            }),
            isLast,
          );
          break;
        }
        case "call": {
          const descriptor = this.buildCallDescriptor(element);
          const isLast = element === node.chain[node.chain.length - 1];
          result = this.awaitChainCall(
            ts.runtimeCall({ callee: result, descriptor, withTags: isLast && lastCallWithTags }),
            isLast,
          );
          break;
        }
        case "unwrap":
          throw new Error(UNWRAP_REACHED_CODEGEN);
      }
    }
    // Normalize the observable value of a *terminal* index read (`obj[key]`,
    // `arr[i]`) to `null` when the key is missing / index is out of bounds.
    // Wrap only the completed chain, and only when its last element is an
    // index. Intermediate missing reads still throw exactly as before (the
    // terminal `__nn` runs last), and the emitted shape is a single
    // `__nn(...)`, never nested.
    //
    // `asLValue` skips the wrap when this access is emitted as an
    // assignment/update *target* (`x[i]++`, `x[i] += v`) — `__nn(x[i]) = ...`
    // is not a valid assignment target. Those targets stay raw lvalues.
    // See docs/dev/language/null-and-undefined.md and issue #409.
    const lastElement = node.chain[node.chain.length - 1];
    if (!asLValue && lastElement?.kind === "index") {
      return ts.call(ts.id("__nn"), [result]);
    }
    return result;
  }

  /** Emit an assignment/update *target*. A `valueAccess` target must stay a
   *  raw lvalue (never `__nn`-wrapped); anything else goes through the normal
   *  value path. Used by `++`/`--` and compound-assignment (`+=` etc.). */
  private processAssignTarget(node: Expression): TsNode {
    return node.type === "valueAccess"
      ? this.processValueAccess(node, true)
      : this.processNode(node);
  }

  private awaitChainCall(callExpr: TsNode, isLast: boolean): TsNode {
    return isLast ? ts.await(callExpr) : ts.raw(`(${this.str(ts.await(callExpr))})`);
  }

  private processBinOpExpression(node: BinOpExpression): TsNode {
    if (MUTATING_OPERATORS.includes(node.operator) && this.isNodeTransition(node.right)) {
      return this.processNode(node.right);
    }
    if (node.operator === "|>") {
      return this.processPipeExpression(node);
    }
    if (node.operator === "catch") {
      return this.processCatchExpression(node);
    }
    if (node.operator === "=~" || node.operator === "!~") {
      return this.processRegexMatchExpression(node);
    }
    if (node.operator === "++" || node.operator === "--") {
      return ts.postfix(this.processAssignTarget(node.left), node.operator);
    }
    if (node.operator === "typeof" || node.operator === "void") {
      return ts.unaryOp(node.operator, this.processNode(node.right));
    }
    if (node.operator === "unary-") {
      return ts.unaryOp("-", this.processNode(node.right), {
        paren: this.needsParensRight(node.right, node.operator),
      });
    }
    // Compound assignment to a global variable: globals are accessed via
    // `__ctx.globals.get(...)`, which is not a valid assignment target,
    // so `foo <op>= rhs` would emit invalid JS. Lower it to an IIFE so
    // the expression still evaluates to the new value (matching JS
    // semantics for `let x = foo += 1`, `return foo += 1`, etc.):
    //
    //   ((__v) => (__ctx.globals.set(file, name, __v), __v))(
    //     __ctx.globals.get(file, name) <op> rhs
    //   )
    const compoundOp = COMPOUND_ASSIGN_TO_BINARY[node.operator];
    if (
      compoundOp !== undefined &&
      node.left.type === "variableName" &&
      node.left.scope === "global"
    ) {
      const name = node.left.value;
      const getNode = ts.scopedVar(name, "global", this.moduleId);
      const rightNode = this.processNode(node.right);
      const newValueExpr = ts.binOp(getNode, compoundOp, rightNode, {
        parenRight: true,
      });
      const setCall = ts.globalSet(this.moduleId, name, ts.id("__v"));
      // Arrow-fn IIFE: `((__v) => (set(...), __v))(newValueExpr)`. The
      // outer parens around the arrow are required — without them JS
      // parses `(__v) => (...)(args)` as an arrow whose body invokes
      // `__v(args)`, never running the IIFE.
      const assigned = ts.raw(`((__v) => (${this.str(setCall)}, __v))(${this.str(newValueExpr)})`);
      return this.tags.compoundAssign(node, assigned);
    }
    // For a compound assignment (`x[i] += v`, `??=`, ...) the left operand is
    // also the assignment target, so it must stay a raw lvalue — never wrapped
    // in `__nn`. For every other binary operator the left is a plain value read
    // and follows the normal (terminal-index-normalizing) path.
    const leftNode =
      COMPOUND_ASSIGN_TO_BINARY[node.operator] !== undefined
        ? this.processAssignTarget(node.left)
        : this.processNode(node.left);
    const rightNode = this.processNode(node.right);
    // All equality operators use unified nullish equality via the `__eq`
    // runtime helper (null and undefined compare equal). There is no strict
    // escape hatch: `===`/`!==` are stylistic aliases that compile identically
    // to `==`/`!=`. See docs/dev/language/null-and-undefined.md.
    if (
      node.operator === "==" ||
      node.operator === "===" ||
      node.operator === "!=" ||
      node.operator === "!=="
    ) {
      const eq = ts.call(ts.id("__eq"), [leftNode, rightNode]);
      const negated = node.operator === "!=" || node.operator === "!==";
      return negated ? ts.not(eq) : eq;
    }
    const binOp = ts.binOp(leftNode, node.operator, rightNode, {
      parenLeft: this.needsParensLeft(node.left, node.operator),
      parenRight: this.needsParensRight(node.right, node.operator),
    });
    if (COMPOUND_ASSIGN_TO_BINARY[node.operator] === undefined) {
      return binOp;
    }
    return this.tags.compoundAssign(node, binOp);
  }

  private processRegexMatchExpression(node: BinOpExpression): TsNode {
    const leftNode = this.processNode(node.left);
    const rightNode = this.processNode(node.right);
    // foo =~ /bar/ → /bar/.test(foo)
    // foo !~ /bar/ → !(/bar/.test(foo))
    const testCall = ts.call(ts.prop(rightNode, "test"), [leftNode]);
    if (node.operator === "!~") {
      return ts.unaryOp("!", testCall, { paren: true });
    }
    return testCall;
  }

  private processCatchExpression(node: BinOpExpression): TsNode {
    const left = this.processNode(node.left);
    const right = this.processNode(node.right);
    return ts.await(
      ts.call(ts.id("__catchResult"), [
        left,
        ts.arrowFn([], ts.statements([ts.return(right)]), { async: true }),
      ]),
    );
  }

  /**
   * An expression compiled for a copy: an assignment, a `return`, the
   * fallback of a `catch`. It gives the value and its tags together, so the
   * copy can store both (valueTags.ts).
   *
   * A value that comes from a call is read in a line of its own, because
   * the call returns the pair:
   *
   *     const [__value, __valueTags] = await __callWithTags(__run, readKey, { … });
   *
   * Every other expression has tags that can be read in place, or none.
   */
  private compileValue(
    node: AgencyNode,
    // Names the two constants. Top-level code shares one scope, so it
    // passes names that carry the statement's position.
    temp: (name: string) => string = (name) => this.statementTemp(name),
  ): CompiledValue {
    const call = this.callWithTags(node);
    if (call === null) {
      return this.tags.inPlace(node);
    }
    const value = temp("__value");
    const tags = temp("__valueTags");
    return {
      get: [ts.constDecl(`[${value}, ${tags}]`, call)],
      value: ts.id(value),
      tags: ts.id(tags),
    };
  }

  /**
   * `node` as a call that gives `[value, tags]`, or null when `node` is not
   * a call that can: a call to a TypeScript helper, an `llm()` call, or an
   * expression that is not a call.
   */
  private callWithTags(node: AgencyNode): TsNode | null {
    if (node.type === "functionCall") {
      return this.callKind(node) === "dispatch" ? this.hostDirectOrDispatchCall(node, true) : null;
    }
    if (node.type === "valueAccess") {
      const last = node.chain[node.chain.length - 1];
      const endsInCall = last?.kind === "methodCall" || last?.kind === "call";
      return endsInCall ? this.processValueAccess(node, false, true) : null;
    }
    if (node.type === "binOpExpression" && node.operator === "catch") {
      return this.catchWithTags(node);
    }
    return null;
  }

  /**
   * `result catch fallback`, giving the value with its tags. A success is
   * unwrapped to its value, which has the tags of the success's `value`
   * field. A failure gives the fallback, with the fallback's tags.
   */
  private catchWithTags(node: BinOpExpression): TsNode {
    const fallback = this.compileValue(node.right);
    const fallbackFn = ts.arrowFn(
      [],
      ts.statements([
        ...fallback.get,
        ts.return(ts.arr([fallback.value, fallback.tags ?? ts.id("undefined")])),
      ]),
      { async: true },
    );
    return ts.await(
      ts.call(ts.id("__catchResultWithTags"), [this.processNode(node.left), fallbackFn]),
    );
  }

  private processPipeExpression(node: BinOpExpression): TsNode {
    const left = this.processNode(node.left);
    return this.pipes.bind(left, node.right);
  }

  /** The body of the function `__tryCall` runs. An `llm()` call compiles to
   *  statements that store the reply in a local, so the body has to return
   *  that local, or `__tryCall` wraps `undefined`. The reply is text: the
   *  type checker gives `try llm(...)` the type `Result<string>`.
   *
   *  A call that paused on an interrupt returns the interrupts the same
   *  way. `__tryCall` passes them through unwrapped, and the code after it
   *  halts the scope, as it does for any tried call. */
  private triedCallBody(node: TryExpression): { body: TsNode; withTags: boolean } {
    if (node.call.type === "functionCall" && node.call.functionName === "llm") {
      const body = ts.statements([
        this.processLlmCall(promptTarget("local"), undefined, node.call, "return"),
        ts.return(ts.scopedVar(DEFAULT_PROMPT_NAME, "local", this.moduleId)),
      ]);
      return { body, withTags: false };
    }
    // A tried call that gives its tags with its value: `try` keeps them on
    // the `value` field of the success it makes (`__tryCallWithTags`).
    const call = this.callWithTags(node.call);
    if (call !== null) {
      return { body: call, withTags: true };
    }
    return { body: this.processNode(node.call as AgencyNode), withTags: false };
  }

  private processTryExpression(node: TryExpression): TsNode {
    if (node.call.type === "functionCall" && node.call.functionName === "throw") {
      throw new Error("Cannot use 'try' with 'throw' — throw always raises an error.");
    }
    const tried = this.triedCallBody(node);
    const args: TsNode[] = [ts.raw("__run.log"), ts.arrowFn([], tried.body, { async: true })];
    const scope = this.scopes.current();
    if (scope.type === "function") {
      const opts: Record<string, TsNode> = {
        // Inside the function body's withAlsFrame wrap — strict
        // accessor so a missing frame throws cleanly instead of a
        // generic "Cannot read 'getResultCheckpoint' of undefined".
        checkpoint: ts.raw("__run.ctx.getResultCheckpoint()"),
        functionName: ts.str((scope as FunctionScope).functionName),
        args: ts.raw("__stack.args"),
      };
      // Thrown-path stamping: if the try'd callee is destructive and THROWS
      // (a JS extern that raises rather than returning a failure), the
      // failure __tryCall constructs must carry destructiveRan. A callee
      // that RETURNS a failure is passed through unchanged and stamped by
      // the caller-side outcome flip instead. A lifted argument sets no
      // mark of its own: the tried call's __tryCall adds this one.
      if (
        !node.isArgument &&
        node.call.type === "functionCall" &&
        this.compilationUnit.destructiveFunctions[node.call.functionName]
      ) {
        opts.destructiveRan = ts.bool(true);
      }
      args.push(ts.obj(opts));
    }
    const lifted = this.liftedTryArguments(node);
    if (lifted) {
      if (scope.type !== "function") {
        // Only a function passes failure options. Hold their position.
        args.push(ts.id("undefined"));
      }
      args.push(lifted);
    }
    return ts.await(ts.call(ts.id(tried.withTags ? "__tryCallWithTags" : "__tryCall"), args));
  }

  /** The fourth argument of `__tryCall`, for a `try` the hoist pass marked
   *  (`walkTry` in lib/preprocessors/hoistCalls.ts): the temps of the
   *  argument calls before this one, and whether this call is itself a
   *  lifted argument. Null for every other `try`. */
  private liftedTryArguments(node: TryExpression): TsNode | null {
    const temps = node.argumentTemps ?? [];
    if (!node.isArgument && temps.length === 0) {
      return null;
    }
    const lifted: Record<string, TsNode> = {
      earlier: ts.arr(temps.map((temp) => this.processNode(temp))),
    };
    if (node.isArgument) {
      lifted.isArgument = ts.bool(true);
    }
    return ts.obj(lifted);
  }

  // ------- Class compilation -------

  private processNewExpression(node: NewExpression): TsNode {
    const args = node.arguments.map((a) => this.processNode(a as AgencyNode));
    return ts.new(ts.id(node.className), args);
  }

  private processSchemaExpression(node: SchemaExpression): TsNode {
    const zodSchema = this.zodSchemaFor(node.typeArg);
    return ts.new(ts.id("Schema"), [ts.raw(zodSchema)]);
  }

  /**
   * A type pattern's runtime test (`x is T`, arm `p: T`). Tier 1 (coarse
   * primitives and `any[]`) compiles to `__coarseTypeTest(v, kind)`; every
   * other type reuses the bang's validation path via `validateExpr`, wrapped
   * in `isSuccess(...)` — shape AND `@validate` validators decide the match.
   */
  /** An unchecked cast exists only for the type checker. A checked cast is
   *  the same validation a `!` declaration runs. */
  private processCastExpression(node: CastExpression): TsNode {
    const value = this.processNode(node.expression);
    if (!node.checked) {
      return value;
    }
    return this.validateExpr(node.targetType, value);
  }

  private processTypeTestExpression(node: TypeTestExpression): TsNode {
    const value = this.processNode(node.expression);
    const coarse = coarseKindFor(node.typeHint);
    if (coarse !== null) {
      return ts.call(ts.id("__coarseTypeTest"), [value, ts.str(coarse)]);
    }
    return ts.call(ts.id("isSuccess"), [this.validateExpr(node.typeHint, value)]);
  }

  /**
   * After the ALS migration AND the trailing-`state`-arg drop, every
   * Agency call site reads `ctx` / `stack` / `threads` / `callsite`
   * from the active `agencyStore` frame. `__call` / `__callMethod` no
   * longer accept a state-extras object, and the codegen never emits
   * one. This helper is kept as a stable seam in case future codegen
   * needs to attach per-call metadata, but for now it always returns
   * `undefined` — callers should simply omit the third positional.
   *
   * Async-fork sites that need to override the active branch stack
   * wrap their `__call(...)` invocation in an `agencyStore.run`
   * frame in codegen (see `emitRuntimeDispatchCall`) — not via this
   * helper.
   */
  private buildStateConfig(): TsNode | undefined {
    return undefined;
  }

  private processIfElseWithSteps(node: IfElse): TsNode {
    const id = this.steps.currentId();

    // Flatten the else-if chain.
    // Each branch gets a unique range of substep IDs so source map
    // entries never collide between branches.
    const branches: { condition: TsNode; body: TsNode[] }[] = [];
    let elseBranch: TsNode[] | undefined;
    let nextStartId = 0;

    const thenBody = this.processBodyAsParts(node.thenBody, nextStartId);
    nextStartId += thenBody.length;
    branches.push({
      condition: this.processNode(node.condition),
      body: thenBody,
    });

    let current: IfElse | undefined = flattenedElseIf(node);
    let remainingElse = current ? undefined : node.elseBody;

    while (current) {
      const body = this.processBodyAsParts(current.thenBody, nextStartId);
      nextStartId += body.length;
      branches.push({
        condition: this.processNode(current.condition),
        body,
      });
      const next = flattenedElseIf(current);
      if (next) {
        current = next;
      } else {
        remainingElse = current.elseBody;
        current = undefined;
      }
    }

    if (remainingElse && remainingElse.length > 0) {
      elseBranch = this.processBodyAsParts(remainingElse, nextStartId);
    }

    return ts.runnerIfElse({
      id,
      branches,
      elseBranch,
      matchId: node.matchExprId,
    });
  }

  /** True when `name` means a `for` loop's variable here. The generated loop
   *  body gets the variable as a JavaScript parameter, so reads and writes
   *  both use the bare name and not a slot on the frame. */
  private isLoopVar(name: string): boolean {
    return this.loopVars.includes(name);
  }

  /**
   * Where a variable's value is held, which is where its tags are kept.
   * This follows `generateLiteral`, which compiles the read of a variable.
   * Null for a name that is not on a frame or in a module's globals: a
   * static, an import, a builtin.
   */
  private variableLocation(variable: VariableNameLiteral): TagLocation | null {
    const name = variable.value;
    if (this.isLoopVar(name)) {
      // A loop's variable is a parameter of the loop body and has no slot
      // on a frame. Its tags are on the record of the round.
      if (!Object.hasOwn(this.loopVarTags, name)) {
        return null;
      }
      const held = this.loopVarTags[name];
      return { container: ts.raw(held.container), key: ts.str(held.key) };
    }
    if (variable.scope === undefined || variable.scope === "imported") {
      // The value of a `match` used as an expression (`generateLiteral`).
      const isMatchValue = isMatchValName(name) && !BUILTIN_VARIABLES.includes(name);
      return isMatchValue ? this.frameLocation(this.matchValFrameScope(), name, 0) : null;
    }
    return this.frameLocation(variable.scope, name, variable.blockDepth ?? 0);
  }

  /** The frame record, or the module's globals record, that holds the
   *  variable `name` of this scope. */
  private frameLocation(scope: ScopeType, name: string, blockDepth: number): TagLocation | null {
    if (scope === "global") {
      const record = ts.raw(`__run.globals.moduleRecord(${JSON.stringify(this.moduleId)})`);
      return { container: record, key: ts.str(name) };
    }
    const blockFrameVar =
      scope === "block" || scope === "blockArgs"
        ? this.scopes.blockFrameVar(blockDepth)
        : undefined;
    const record = frameRecordCode(scope, blockFrameVar);
    return record === null ? null : { container: ts.raw(record), key: ts.str(name) };
  }

  private processForLoopWithSteps(node: ForLoop): TsNode {
    const id = this.steps.currentId();

    // Register loop variables so they bypass scope resolution. The list from
    // before the loop is put back after it, so an inner loop that uses an
    // outer loop's name does not remove the outer loop's entry.
    const outerLoopVars = this.loopVars;
    const outerLoopVarTags = this.loopVarTags;
    this.loopVars = [...outerLoopVars, ...loopVarNames(node)];

    const subKey = this.steps.joined();
    // The body reads the tags of the loop's variables from the record of
    // the round, which `runner.loop` passes it under this name.
    const roundVar = `__round_${subKey.replace(/[^\w]/g, "_")}_${id}`;
    this.loopVarTags = { ...outerLoopVarTags };
    if (typeof node.itemVar === "string") {
      this.loopVarTags[node.itemVar] = { container: roundVar, key: "item" };
    }
    if (node.indexVar !== undefined) {
      this.loopVarTags[node.indexVar] = { container: roundVar, key: "second" };
    }

    this.steps.pushLoop(subKey);
    const bodyNodes = this.processBodyAsParts(node.body);
    this.steps.popLoop();

    this.loopVars = outerLoopVars;
    this.loopVarTags = outerLoopVarTags;

    // For range form, build an array expression: Array.from({length: end - start}, (_, i) => i + start)
    // Actually, the Runner's loop() takes an array of items. For range loops,
    // we generate the range as an array expression.
    if (node.iterable.type === "functionCall" && node.iterable.functionName === "range") {
      const args = node.iterable.arguments;
      const startNode = args.length >= 2 ? this.processCallArg(args[0]) : ts.num(0);
      const endNode =
        args.length >= 2 ? this.processCallArg(args[1]) : this.processCallArg(args[0]);
      // Generate: Array.from({length: end - start}, (_, i) => i + start)
      const rangeExpr = ts.raw(
        `Array.from({length: ${printTs(endNode, 0)} - ${printTs(startNode, 0)}}, (_, __i) => __i + ${printTs(startNode, 0)})`,
      );
      return ts.runnerLoop({
        id,
        items: rangeExpr,
        itemVar: node.itemVar as string,
        body: bodyNodes,
      });
    }

    const iterableNode = this.processNode(node.iterable);

    return ts.runnerLoop({
      id,
      items: iterableNode,
      itemVar: node.itemVar as string,
      indexVar: node.indexVar,
      roundVar,
      body: bodyNodes,
    });
  }

  private processWhileLoopWithSteps(node: WhileLoop): TsNode {
    const id = this.steps.currentId();
    const subKey = this.steps.joined();
    const condition = this.processNode(node.condition);

    this.steps.pushLoop(subKey);
    const bodyNodes = this.processBodyAsParts(node.body);
    this.steps.popLoop();

    return ts.runnerWhileLoop({ id, condition, body: bodyNodes });
  }

  private processMatchBlockWithSteps(node: MatchBlock): TsNode {
    const id = this.steps.currentId();
    const expression = this.processNode(node.expression);

    // MatchBlock.cases may also carry comment/newLine entries; keep only real
    // arms (type-narrowing filter, not a cast).
    const filteredCases = node.cases.filter(
      (c): c is MatchBlockCase => c.type === "matchBlockCase",
    );

    const branches: { condition: TsNode; body: TsNode[] }[] = [];
    let elseBranch: TsNode[] | undefined;
    let nextStartId = 0;

    for (const caseItem of filteredCases) {
      const body = this.processBodyAsParts(caseItem.body, nextStartId);
      nextStartId += body.length;
      if (caseItem.caseValue === "_") {
        elseBranch = body;
      } else {
        branches.push({
          condition: ts.binOp(
            expression,
            "===",
            this.processNode(caseItem.caseValue as AgencyNode),
          ),
          body,
        });
      }
    }

    return ts.runnerIfElse({
      id,
      branches,
      elseBranch,
      matchId: node.matchExprId,
    });
  }

  /** Lowered `return` inside a match arm used as an expression. Same
   *  halt+return shape as `processReturnStatement`, but the value is stored as
   *  the match result via `runner.exitMatch` and control unwinds to the owning
   *  ifElse rather than the enclosing function. Never produced by the parser —
   *  only by pattern lowering (Task 6). */
  /** Whether `value` calls a node. The run moves to that node and does not come
   *  back, so the call compiles to statements that end the step. In
   *  `const reply = second("a")` nothing is ever put in `reply`. */
  private isNodeTransition(value: AgencyNode | MessageThread | undefined): boolean {
    return value?.type === "functionCall" && this.names.isGraphNode(value.functionName);
  }

  /** A graph-node call is a control-flow transition, not a value, so it cannot
   *  be the result of a match/if arm. `processMatchYield` catches the common
   *  case where the arm value is yielded directly; but a single-expression arm
   *  whose value may interrupt is hoisted to a temp binding first (#430), which
   *  hides the call from that check — so `_processAssignmentInner` re-runs this
   *  guard on the marked binding. Shared here to keep one error message. */
  private assertMatchArmValueNotGraphNode(value: Expression | MessageThread | undefined): void {
    if (this.isNodeTransition(value)) {
      throw new Error(
        "a match arm cannot return a graph node transition; a node call is " +
          "control flow, not a value — use if/else statements for node dispatch",
      );
    }
  }

  private processMatchYield(node: MatchYield): TsNode {
    // A graph-node call compiles to a goto/halt transition statement (see
    // generateNodeCallExpression), which is control flow — it cannot serve as
    // the value argument of `runner.exitMatch(id, <value>)`. Reject it with a
    // clear compile error rather than emitting invalid TypeScript.
    this.assertMatchArmValueNotGraphNode(node.value);
    const value = node.value ? this.processNode(node.value) : ts.id("null");
    // Plain-mode (handler) match expressions wrap their arms in an async IIFE
    // (see processMatchExpressionPlain): a yield is a real `return` out of that
    // IIFE, not the stepped `runner.exitMatch` unwind — so the handler never
    // sets the `_matchExit` flag that it has no `runner.ifElse` to clear.
    if (this.insidePlainMatchExpr) {
      return ts.return(value);
    }
    const tags = node.value ? this.tags.tagsOf(node.value) : null;
    return ts.runnerExitMatch({ matchId: node.matchId, value, tags: this.tags.guarded(tags) });
  }

  /**
   * Plain-mode (handler body) routing for the two lowered shapes of a branching
   * construct: a match expression (literal arms → `matchBlock`, pattern arms →
   * `ifElse`, both carrying `matchExprId`) becomes a self-contained IIFE; a plain
   * statement match / if compiles as ordinary JS. Single source of truth so the
   * `matchBlock` and `ifElse` dispatch cases can't drift apart — a mismatch would
   * silently emit a statement match whose consumer reads an unassigned
   * `__matchval_N` as `undefined`.
   */
  private processPlainBranching(node: MatchBlock | IfElse): TsNode {
    return node.matchExprId !== undefined
      ? this.processMatchExpressionPlain(node)
      : this.processBlockPlain(node);
  }

  /**
   * Compile an expression-position `match` inside a handler body (plain mode).
   *
   * Stepped code unwinds a match arm's value via `runner.exitMatch` + the owning
   * `runner.ifElse` clearing `_matchExit`. A handler body compiles to plain JS
   * with no owning `runner.ifElse`, so that protocol would leak the flag and
   * silently skip the rest of the enclosing node. Instead we emit the arm
   * dispatch as an async IIFE whose arms `return` their value, and store the
   * result in the `__matchval_<id>` frame local the consumer reads:
   *
   *   __stack.locals.__matchval_<id> = await (async () => { <if-chain> })();
   *
   * `node` is either the pass-through `matchBlock` (literal arms) or the lowered
   * `ifElse` chain (pattern arms) — both carry `matchExprId`. `processBlockPlain`
   * builds the plain if/else for either; `insidePlainMatchExpr` makes the arms'
   * `matchYield` nodes emit real returns out of the IIFE.
   */
  private processMatchExpressionPlain(node: MatchBlock | IfElse): TsNode {
    const matchId = node.matchExprId!;
    const prev = this.insidePlainMatchExpr;
    this.insidePlainMatchExpr = true;
    let ifChain: TsNode;
    try {
      ifChain = this.processBlockPlain(node);
    } finally {
      // Restore in a finally so an emission error inside an arm can't leak the
      // flag and turn a later sibling `matchYield` into a bare `return`.
      this.insidePlainMatchExpr = prev;
    }
    return ts.assign(
      ts.scopedVar(matchValName(matchId), this.matchValFrameScope(), this.moduleId),
      ts.await(ts.iife({ async: true, body: [ifChain] })),
    );
  }

  /**
   * The frame a `__matchval_<id>` temp lives in: `__bstack` inside a block,
   * `__stack` in a node or function. The stepped writer (`runner.exitMatch`)
   * uses the running runner's frame, which is the same choice. Every read
   * and the plain-mode write go through here so they cannot drift (#928).
   */
  private matchValFrameScope(): "block" | "local" {
    return this.scopes.current().type === "block" ? "block" : "local";
  }

  private processImportStatement(node: ImportStatement): TsNode {
    // A pkg:: import is looked up from the source file, the one whose
    // node_modules the symbol table searched. compileSource names no output
    // file at all; its unit always has `fromFile`, the mirrored source.
    const from = toCompiledImportPath(
      node.modulePath,
      this.compilationUnit.fromFile ?? this.outputFile ?? path.resolve(this.moduleId),
    );
    const aliasesFull = this.scopes.visibleTypeAliasesFull();
    // Non-validated value-only-parameterized aliases (e.g. `type
    // OneOf(choices) = string` with only `@jsonSchema`) emit nothing at their
    // declaration site (see processTypeAlias) because every use-site inlines a
    // fresh schema. Importing such a name from the compiled target module
    // would fail with "does not provide an export" and registering it as a
    // tool would reference an undefined local — so filter them out.
    //
    // A VALIDATED value-param alias now compiles to (and exports) a descriptor
    // factory, so it IS importable; only the non-validated ones are filtered.
    const isInlinedAlias = (name: string): boolean => {
      const entry = aliasesFull[name];
      if (!entry?.valueParams || entry.valueParams.length === 0) return false;
      if (entry.typeParams && entry.typeParams.length > 0) return false;
      return !hasAliasValidate(entry, aliasesFull);
    };
    const imports = node.importedNames.map((nameType) => {
      switch (nameType.type) {
        case "namedImport": {
          const keptNames = nameType.importedNames
            .map(declaredName)
            .filter((name) => !isInlinedAlias(name));
          if (keptNames.length === 0) return ts.empty();
          return ts.importDecl({
            importKind: "named",
            names: keptNames.map((name) => {
              const alias = nameType.aliases[name];
              return alias ? { name, alias } : name;
            }),
            from,
          });
        }
        case "namespaceImport":
          return ts.importDecl({
            importKind: "namespace",
            namespaceName: nameType.importedNames,
            from,
          });
        case "defaultImport":
          return ts.importDecl({
            importKind: "default",
            defaultName: nameType.importedNames,
            from,
          });
      }
    });
    const importNode = imports.length === 1 ? imports[0] : ts.statements(imports);

    // Auto-register any AgencyFunction instances imported from .agency files.
    if (node.isAgencyImport) {
      for (const nameType of node.importedNames) {
        switch (nameType.type) {
          case "namedImport":
            for (const name of nameType.importedNames.map(declaredName)) {
              if (isInlinedAlias(name)) continue;
              const vpEntry = aliasesFull[name];
              // A value-param alias imports as a descriptor factory, not an
              // AgencyFunction — never register it as an LLM tool.
              if (vpEntry?.valueParams && vpEntry.valueParams.length > 0) {
                continue;
              }
              const localName = nameType.aliases[name] ?? name;
              this.toolRegistrations.push(ts.raw(`__registerTool(${localName});`));
            }
            break;
          case "namespaceImport": {
            const ns = nameType.importedNames;
            this.toolRegistrations.push(
              ts.raw(
                `for (const [__k, __v] of Object.entries(${ns})) { __registerTool(__v, __k); }`,
              ),
            );
            break;
          }
        }
      }
    }
    return importNode;
  }

  private processImportNodeStatement(_node: ImportNodeStatement): TsNode {
    return ts.empty(); // handled in preprocess
  }

  // ------- TsRaw wrapper methods (template-heavy) -------

  /**
   * Process a block argument into a wrapped AgencyFunction TsNode.
   * Shared by generateFunctionCallExpression and buildCallDescriptor.
   */
  /**
   * Compile a block body in stepped mode even when the block appears inside
   * a handler body. A block gets its own frame and Runner, so its `return`
   * must be `runner.halt(...)`, not the handler's plain `return` (which would
   * exit a step callback and drop the value). Resets both plain-mode flags
   * for the duration of `compile` and restores them after.
   *
   * The names the block owns are left out of the loop variables for the same
   * time. In `for (x in rows) { map(ys) as y { let x = 1 } }`, `x` inside the
   * `map` block is the block's own variable.
   */
  private compileBlockBody<T>(block: BlockArgument, compile: () => T): T {
    const prevHandler = this.insideHandlerBody;
    const prevMatch = this.insidePlainMatchExpr;
    const prevLoopVars = this.loopVars;
    this.insideHandlerBody = false;
    this.insidePlainMatchExpr = false;
    this.loopVars = prevLoopVars.filter((name) => !blockOwnsName(block, name));
    try {
      return compile();
    } finally {
      this.insideHandlerBody = prevHandler;
      this.insidePlainMatchExpr = prevMatch;
      this.loopVars = prevLoopVars;
    }
  }

  private processBlockArgument(
    node: Pick<FunctionCall, "block"> & { functionName?: string },
  ): TsNode {
    const block = node.block!;
    const fnDef = node.functionName
      ? this.compilationUnit.functionDefinitions[node.functionName]
      : undefined;
    const imported = node.functionName
      ? this.compilationUnit.importedFunctions[node.functionName]
      : undefined;
    const paramList = fnDef?.parameters ?? imported?.parameters;
    const blockType = paramList
      ?.map((p) => p.typeHint)
      .find((t): t is BlockType => t?.type === "blockType");

    const blockParams: TsParam[] = block.params.map((p, i) => ({
      name: p.name,
      typeAnnotation: blockType?.params[i]
        ? formatTypeHintTs(blockType.params[i].typeAnnotation)
        : "any",
    }));

    const blockName = this.steps.nextBlockName();
    const parentScopeName = this.scopes.currentName();
    // The stamped yield (annotated guards, #580) rides along; the other
    // two block push sites (processBlockAsExpression, the fork
    // lowering) never carry a guard's block argument and stay bare.
    this.scopes.push({
      type: "block",
      blockName,
      declaredYieldType: block.declaredYieldType,
    });
    this._sourceMapBuilder.enterBlockScope(this.moduleId, blockName, this.steps.snapshot().length);
    const compiledFinalize = this.compileBlockBody(block, () =>
      this.finalize.compileScope({
        body: block.body,
        scopeName: blockName,
        errorVar: "__blockError",
        compileBodyRest: (rest) => this.processBodyAsParts(rest),
      }),
    );
    this._sourceMapBuilder.exitBlockScope();
    this.scopes.pop();

    const bodyStr = compiledFinalize.bodyCode.map((n) => printTs(n, 1)).join("\n");

    // A decorated body's block ends the claim its rebind made on the
    // function's frame (lib/runtime/rebind.ts).
    const rebind = block.body[0];
    const rebindRelease =
      rebind?.type === "rebindParameters" ? `__releaseRebind(__stack, ${rebind.depth});\n` : "";
    const blockSetupCode = renderBlockSetup.default({
      params: block.params.map((p) => ({
        paramName: p.name,
        paramNameQuoted: JSON.stringify(p.name),
      })),
      moduleId: JSON.stringify(this.moduleId),
      scopeName: JSON.stringify(blockName),
      frameVar: `__bframe_${blockName}`,
      body: bodyStr,
      finalizeDecl: compiledFinalize.declText,
      abortReturn: compiledFinalize.abortReturn,
      rebindRelease,
    });

    // A block takes the run it is called under first, like a function.
    const blockFn = ts.arrowFn(
      [{ name: "__run", typeAnnotation: "__Run" }, ...blockParams],
      ts.statements([ts.raw(blockSetupCode)]),
      { async: true },
    );
    return ts.agencyFunctionWrap(
      blockFn,
      blockName,
      this.moduleId,
      block.params.map((p) => ({ name: p.name })),
    );
  }

  /**
   * Compile a BlockArgument that appears as a standalone expression
   * (e.g. as a named arg value in .partial(), or assigned to a variable).
   * Uses type annotations on the block params if present, falls back to 'any'.
   */
  private processBlockAsExpression(block: BlockArgument): TsNode {
    const blockParams: TsParam[] = block.params.map((p) => ({
      name: p.name,
      typeAnnotation: p.typeHint ? formatTypeHintTs(p.typeHint) : "any",
    }));

    const blockName = this.steps.nextBlockName();
    const parentScopeName = this.scopes.currentName();
    this.scopes.push({ type: "block", blockName });
    this._sourceMapBuilder.enterBlockScope(this.moduleId, blockName, this.steps.snapshot().length);
    const compiledFinalize = this.compileBlockBody(block, () =>
      this.finalize.compileScope({
        body: block.body,
        scopeName: blockName,
        errorVar: "__blockError",
        compileBodyRest: (rest) => this.processBodyAsParts(rest),
      }),
    );
    this._sourceMapBuilder.exitBlockScope();
    this.scopes.pop();

    const bodyStr = compiledFinalize.bodyCode.map((n) => printTs(n, 1)).join("\n");

    const blockSetupCode = renderBlockSetup.default({
      params: block.params.map((p) => ({
        paramName: p.name,
        paramNameQuoted: JSON.stringify(p.name),
      })),
      moduleId: JSON.stringify(this.moduleId),
      scopeName: JSON.stringify(blockName),
      frameVar: `__bframe_${blockName}`,
      body: bodyStr,
      finalizeDecl: compiledFinalize.declText,
      abortReturn: compiledFinalize.abortReturn,
      rebindRelease: "",
    });

    // A block takes the run it is called under first, like a function.
    const blockFn = ts.arrowFn(
      [{ name: "__run", typeAnnotation: "__Run" }, ...blockParams],
      ts.statements([ts.raw(blockSetupCode)]),
      { async: true },
    );
    return ts.agencyFunctionWrap(
      blockFn,
      blockName,
      this.moduleId,
      block.params.map((p) => ({ name: p.name })),
    );
  }

  /**
   * Classify a parameter's contribution to a tool's JSON schema.
   *
   * Single source of truth for "what does this param contribute?" — consumed
   * by `buildToolDefinition` (and only by it). Three outcomes:
   *
   *   - `drop`   : function-typed, function-union, or variadic-of-function.
   *                Omitted from the schema entirely. The required-vs-optional
   *                distinction is enforced separately by the tool-binding
   *                validator (lib/typeChecker/toolBlockBinding.ts).
   *   - `scalar` : a regular field — type derived from the declared hint
   *                (`string` is the historical default for untyped params).
   *                A param with a `@param` line in the docstring, a default,
   *                or both is finished by `__paramSchema`, which puts the
   *                description on the argument and makes a param with a
   *                default optional.
   *   - `array`  : a variadic param whose element type is non-function. The
   *                emitted schema is `z.array(<element>)` so the LLM supplies
   *                the whole spread as a single array via the named-array
   *                calling convention (`foo(rest: [1,2,3])`).
   */
  private paramSchemaContribution(
    param: FunctionParameter,
    pendingAliases: Set<string>,
    doc: string | null,
  ): { kind: "drop" } | { kind: "scalar"; zod: string } | { kind: "array"; zod: string } {
    if (isFunctionTyped(param)) return { kind: "drop" };

    if (param.variadic) {
      // For `...xs: T[]`, the typeHint is the array type already; for the
      // untyped fallback `...xs`, fall back to `string[]` to match the
      // historical default for untyped non-variadic params below.
      const elementHint =
        param.typeHint?.type === "arrayType"
          ? param.typeHint.elementType
          : (param.typeHint ?? {
              type: "primitiveType" as const,
              value: "string",
            });
      const elementZod = this.zodSchemaFor(elementHint, pendingAliases);
      const arrayZod = `z.array(${elementZod})`;
      return {
        kind: "array",
        zod:
          doc === null
            ? arrayZod
            : `__paramSchema(${arrayZod}, ${JSON.stringify(doc)}, null, false)`,
      };
    }

    const typeHint = param.typeHint || {
      type: "primitiveType" as const,
      value: "string",
    };
    const zod = this.zodSchemaFor(typeHint, pendingAliases);
    if (!param.defaultValue && doc === null) {
      return { kind: "scalar", zod };
    }
    // A widened optional param (`x?: T` → `T | null`) is already nullable;
    // only a param whose type is not (an explicit default `x: T = 5`) has
    // null added, so a model that sends null for "use the default" is valid.
    const alreadyNullable =
      typeHint.type === "unionType" &&
      typeHint.types.some((t) => t.type === "primitiveType" && t.value === "null");
    const defaultText = param.defaultValue
      ? JSON.stringify(defaultLabel(param.defaultValue))
      : "null";
    const addNullable = !!param.defaultValue && !alreadyNullable;
    return {
      kind: "scalar",
      zod: `__paramSchema(${zod}, ${JSON.stringify(doc)}, ${defaultText}, ${addNullable})`,
    };
  }

  /**
   * A thunk for the zod schema of the value a call to `node` returns, or
   * null when there is none to give: the def declares no return type, or
   * its type holds a function or a `regex` anywhere, which JSON Schema cannot
   * express, directly or through an alias. A `Result<T>`, written directly
   * or through an alias, gives `T`'s schema: a caller reads the value, and
   * a workflow step's reference goes through `.value`, as `describe`'s
   * `returnsResult` says. A thunk, so no schema is built when the module
   * loads, only when something asks; by then every alias const exists.
   * Two things ask: the workflow `catalog`, for exported defs, and
   * `connect`, for any def a program lends as a caller tool.
   */
  private returnSchemaFor(node: FunctionDefinition): TsNode | null {
    const declared = node.returnType ?? null;
    if (declared === null) {
      return null;
    }
    const aliases = this.scopes.visibleTypeAliasesFull();
    const resolved = safeResolveType(declared, aliases);
    const value = resolved.type === "resultType" ? resolved.successType : declared;
    const unrepresentable = this.aliasClosure(value).some(
      (type) => containsFunction(type) || containsRegex(type),
    );
    if (unrepresentable || this.unboundAliasIn(value) !== null) {
      return null;
    }
    return ts.raw(`() => ${this.zodSchemaFor(value)}`);
  }

  /** `type` as written and as `resolveTypeDeep` inlines it (a generic
   *  alias use such as `Box<number>` is not a name, so only the resolved
   *  form shows its body), and the body of every alias either names, at
   *  any depth. */
  private aliasClosure(type: VariableType): VariableType[] {
    const aliases = this.scopes.visibleTypeAliasesFull();
    const types: VariableType[] = [type, resolveTypeDeep(type, aliases)];
    const queue: string[] = [];
    for (const start of types) {
      collectAliasNames(start, queue);
    }
    const seen: string[] = [];
    while (queue.length > 0) {
      const name = queue.shift()!;
      if (seen.includes(name)) {
        continue;
      }
      seen.push(name);
      const entry = aliases[name];
      if (entry !== undefined) {
        types.push(entry.body);
        collectAliasNames(entry.body, queue);
      }
    }
    return types;
  }

  /**
   * An alias the schema for `type` would print by name without a binding,
   * or null. The schema prints a plain alias by name and leaves its body to
   * the module that declares it, so only the names it prints need a
   * binding: those left after `resolveTypeDeep` inlines generic aliases,
   * plus the body of every alias the schema writes in place. Those are a
   * value-parameterized alias, and an alias that reached the type table
   * through an imported signature or another alias's body
   * (`pullTransitiveAliases`), which has no const here and no JavaScript
   * import. One of the second kind that refers to itself cannot be written
   * in place, so it is reported as unbound.
   */
  private unboundAliasIn(type: VariableType): string | null {
    const aliases = this.scopes.visibleTypeAliasesFull();
    const declaredHere = this.aliasEmissionOrder.map((alias) => alias.name);
    const printed: string[] = [];
    collectAliasNames(resolveTypeDeep(type, aliases), printed);
    const seen: string[] = [];
    while (printed.length > 0) {
      const name = printed.shift()!;
      if (seen.includes(name)) {
        continue;
      }
      seen.push(name);
      const entry = aliases[name];
      const hasBinding = declaredHere.includes(name) || this.names.isAgencyImport(name);
      const takesValues = entry !== undefined && (entry.valueParams?.length ?? 0) > 0;
      const pulled = entry?.pulledFrom !== undefined && !hasBinding;
      if (pulled && pulledAliasRefersToItself(name, aliases)) {
        return name;
      }
      if (takesValues || pulled) {
        collectAliasNames(resolveTypeDeep(entry.body, aliases), printed);
        continue;
      }
      if (!hasBinding) {
        return name;
      }
    }
    return null;
  }

  /**
   * Build a tool definition TsNode for an Agency function.
   * Returns ts.id("null") if the function has no parameters (no schema needed for tools).
   *
   * Every "should this param appear in the schema?" decision is funneled
   * through `paramSchemaContribution` — the single classifier that knows
   * which params are dropped (function-typed, function-union, variadic of
   * function), which become scalar, and which become array (variadic).
   * No ad-hoc filter or inline predicate is allowed in this function; the
   * spec's discipline rule (§4.6 rule #3) is enforced by code review.
   */
  private buildToolDefinition(node: FunctionDefinition): TsNode {
    const functionName = declaredName(node.functionName);
    const { parameters } = node;
    if (this.compilationUnit.graphNodes.map((n) => n.nodeName).includes(functionName)) {
      throw new Error(
        `There is already a node named '${functionName}'. Functions can't have the same name as an existing node.`,
      );
    }

    // Tool definitions initialize at module load (the __AgencyFunction
    // const), so alias refs in param schemas need the same pending
    // treatment alias consts get — a def declared BEFORE a type it
    // references used to TDZ-crash (probe-confirmed).
    const pendingAliases = this.pendingAliasesFor(node.loc?.start);
    // Each `@param name - text` line of the docstring moves onto that
    // argument in the schema, and out of the tool description.
    const lifted = liftParamDocs(
      node.docString ? docStringWithConstants(node.docString, this.docStringConstants) : "",
      parameters.filter((p) => !isFunctionTyped(p)).map((p) => p.name),
    );
    const contributions = parameters.map((p) => ({
      param: p,
      contribution: this.paramSchemaContribution(p, pendingAliases, lifted.params[p.name] ?? null),
    }));

    // Declaration order is preserved by iterating `parameters` directly;
    // `properties` is an in-order map of name → zod expression source.
    const properties: Record<string, string> = {};
    for (const { param, contribution } of contributions) {
      if (contribution.kind === "drop") continue;
      properties[param.name] = contribution.zod;
    }

    let schema = "";
    for (const [key, value] of Object.entries(properties)) {
      schema += `"${key.replace(/"/g, '\\"')}": ${value}, `;
    }

    const schemaArg = Object.keys(properties).length > 0 ? `{${schema}}` : "{}";
    // The indentation around the docstring is not part of what the model reads.
    const description = lifted.description.trim();
    return ts.obj({
      name: ts.str(functionName),
      description:
        description !== ""
          ? // Not `ts.str`: different output would change the code fingerprint
            // of every file with a docstring, and a checkpoint paused in one
            // would no longer resume.
            this.generateStringLiteralNode([{ type: "text", value: description }])
          : ts.str("No description provided."),
      schema: $.z()
        .prop("object")
        .call([ts.raw(schemaArg)])
        .done(),
    });
  }

  /**
   * Generate __toolRegistry as an empty object. AgencyFunction.create() calls
   * register local functions into it. Imported and builtin tools are registered
   * here directly. The reviver is bound at the end.
   */
  private generateToolRegistry(): TsNode {
    // __toolRegistry is declared in the imports template (before checkpoint wrappers).
    const stmts: TsNode[] = [];

    // Builtin tools: wrap as AgencyFunction instances
    for (const toolName of BUILTIN_TOOLS) {
      const internalName = builtinFunctionName(toolName) || toolName;
      stmts.push(
        ts.raw(
          renderBuiltinToolRegistration.default({
            toolName,
            toolNameQuoted: JSON.stringify(toolName),
            moduleIdQuoted: JSON.stringify(this.moduleId),
            internalName,
          }),
        ),
      );
    }

    // No-op assignment for historical clarity. `__toolRegistry` is
    // already aliased to `__functionRefReviver.registry` in the imports
    // template, so every module's helpers — and any blocks registered
    // by `AgencyFunction.create` at runtime — live in the same shared
    // object the reviver reads from.
    stmts.push(ts.raw("__functionRefReviver.registry = __toolRegistry;"));

    return ts.statements(stmts);
  }

  /**
   * For Result-returning functions: emit a pinned checkpoint at function entry
   * and a preamble that applies arg overrides on restore (for result.retry()).
   */
  /** `__storeArguments(__stack, { "name": name }, ["name"], argTags)`: puts
   *  the arguments on the frame, each with the tags it was passed with. The runtime decides, on a resume, which of the
   *  passed and the saved value to keep (lib/runtime/storeArguments.ts). */
  private storeArguments(parameters: FunctionParameter[], storeOnFirstEntry: boolean): TsNode[] {
    if (parameters.length === 0) return [];
    const firstEntryOnly = parameters.filter((param) => storeOnFirstEntry || isCheckedParam(param));
    const passed = Object.fromEntries(
      parameters.map((param) => [param.name, this.argumentOrDefault(param)]),
    );
    return [
      ts.call(ts.id("__storeArguments"), [
        ts.id("__stack"),
        ts.obj(passed),
        ts.arr(firstEntryOnly.map((param) => ts.str(param.name))),
        // The tags each argument had in the caller (`CallRecord.argTags`).
        ts.raw("__run.callRecord?.argTags"),
      ]),
    ];
  }

  /** `name`, with the default applied when the argument was left unset. */
  private argumentOrDefault(param: FunctionParameter): TsNode {
    if (!param.defaultValue) {
      return ts.id(param.name);
    }
    return ts.ternary(
      ts.binOp(ts.id(param.name), "===", ts.id("__UNSET")),
      this.processNode(param.defaultValue),
      ts.id(param.name),
    );
  }

  /** A function's `!` parameter checks, emitted once at module level as
   *  `const __name_paramChecks = { name: { typeText, validate: __schemaCheck(() => ...) } }`.
   *  `validate` is `__schemaCheck` for a type that runs no validator and
   *  `__descriptorCheck` for one that reaches a `@validate` tag, the same
   *  split `validateExpr` makes for a checked cast. Both build the schema or
   *  descriptor on the first check and keep it. Empty when the function has
   *  no `!` parameter. */
  private paramChecksDecl(functionName: string, parameters: FunctionParameter[]): TsNode[] {
    const checkedParams = parameters.filter(isCheckedParam);
    if (checkedParams.length === 0) return [];
    return [ts.constDecl(this.paramChecksName(functionName), this.paramChecksTable(checkedParams))];
  }

  private paramChecksTable(checkedParams: FunctionParameter[]): TsNode {
    const entries: Record<string, TsNode> = {};
    for (const param of checkedParams) {
      entries[param.name] = ts.obj({
        typeText: ts.str(formatTypeHint(param.typeHint!)),
        validate: this.paramCheckValidate(param.typeHint!),
      });
    }
    return ts.obj(entries);
  }

  /** The module-level name of a function's `!` parameter checks table. */
  private paramChecksName(functionName: string): string {
    return `__${functionName}_paramChecks`;
  }

  /** The rebind statement a decorated body's block starts with: one
   *  `__rebindParameters` call over a table of the function's parameters,
   *  each default as a thunk compiled here so it sees the function's scope,
   *  then the halt check every parameter check ends with. The function's
   *  block-typed parameters are passed by name as values to keep. */
  private processRebindParameters(node: RebindParameters): TsNode {
    const spec = ts.arr(
      node.parameters.map((param) => {
        const fields: Record<string, TsNode> = {
          name: ts.str(param.name),
          checked: ts.bool(isCheckedParam(param)),
        };
        if (param.defaultValue) {
          fields.defaultValue = ts.arrowFn([], this.processNode(param.defaultValue));
        }
        return ts.obj(fields);
      }),
    );
    const checks = node.parameters.some(isCheckedParam)
      ? ts.id(this.paramChecksName(node.functionName))
      : ts.id("null");
    const kept: Record<string, TsNode> = {};
    for (const name of node.blockParameters) {
      kept[name] = $(ts.stack("args")).index(ts.str(name)).done();
    }
    const record = $(ts.id("__bstack")).prop("args").index(ts.str(node.record)).done();
    // The function by its registry key, which a parameter of the same name
    // cannot shadow the way the module-level constant can.
    const fn = $(ts.id("__toolRegistry"))
      .index(ts.str(`${this.moduleId}:${node.functionName}`))
      .done();
    return ts.statements([
      ts.awaitCall(ts.id("__rebindParameters"), [
        ts.runtime.run,
        ts.id("runner"),
        ts.id("__stack"),
        fn,
        record,
        ts.obj(kept),
        spec,
        checks,
        ts.num(node.depth),
      ]),
      ts.if(ts.prop(ts.id("runner"), "halted"), ts.return()),
    ]);
  }

  /** `await __checkParams(__run, runner, __stack, "name", __name_paramChecks, names)`
   *  and the halted return, over the `!` parameters; nothing when none is
   *  checked. Functions and nodes both start with it (see the "step 0"
   *  section of docs/dev/language/validation-annotations.md). */
  private checkParamsCall(functionName: string, parameters: FunctionParameter[]): TsNode[] {
    const names = parameters.filter(isCheckedParam).map((param) => param.name);
    if (names.length === 0) {
      return [];
    }
    return [
      ts.awaitCall(ts.id("__checkParams"), [
        ts.runtime.run,
        ts.id("runner"),
        ts.id("__stack"),
        ts.str(functionName),
        ts.id(this.paramChecksName(functionName)),
        ts.arr(names.map((name) => ts.str(name))),
      ]),
      ts.if(ts.prop(ts.id("runner"), "halted"), ts.return()),
    ];
  }

  /**
   * The argument overrides a resume can carry (`agency resume --arg` or
   * `restore(cp, { args })`). `__takeArgOverrides` writes the ones that
   * name this frame into the argument slots and returns their names, or
   * `undefined` when none were pending. The parameter locals are then
   * re-read from the slots, since `onFunctionStart` reports them. Emitted
   * in the preamble, after the stores and before step 0, in every
   * function, so overrides addressed to a function with no parameters are
   * still consumed. An override is checked only when step 0 runs on this
   * entry; see "Overridden arguments" in
   * docs/dev/language/validation-annotations.md.
   */
  private takeArgOverrides(parameters: FunctionParameter[]): TsNode[] {
    const take = ts.call(ts.id("__takeArgOverrides"), [
      ts.id("__ctx"),
      ts.id("__stack"),
      ts.arr(parameters.map((param) => ts.str(param.name))),
    ]);
    if (parameters.length === 0) return [take];
    const reads = parameters.map((param) =>
      ts.assign(ts.id(param.name), $(ts.stack("args")).index(ts.str(param.name)).done()),
    );
    return [
      ts.constDecl("__overridden", take),
      ts.if(ts.binOp(ts.id("__overridden"), "!==", ts.id("undefined")), ts.statements(reads)),
    ];
  }

  /**
   * Build the body statements for an Agency function or class method.
   * Includes setup, runner, result checkpoint, try/catch/finally, hooks.
   * Shared between processFunctionDefinition and class method compilation.
   */
  private buildFunctionBody(opts: {
    functionName: string;
    parameters: FunctionParameter[];
    bodyCode: TsNode[];
    hoistedAliases?: TsNode[];
    inDestructiveFunction?: boolean;
    /** True for a decorated def: every parameter is stored on first entry
     *  only, so a resume keeps what the decorator rebound. */
    storeOnFirstEntry?: boolean;
    /** The def's compiled finalize (FinalizeCodegen.compileScope). The
     *  closure declaration goes in the setup so the catch (and the
     *  post-call guards inside the body) can call it; the abort return
     *  goes in the catch template. */
    finalize: CompiledScopeFinalize;
  }): TsNode[] {
    const { functionName, parameters, bodyCode } = opts;
    const hoistedAliases = opts.hoistedAliases ?? [];
    const args = parameters.map((p) => p.name);

    // Build args object for hook data
    const argsObj: Record<string, TsNode> = {};
    for (const arg of args) {
      argsObj[arg] = ts.id(arg);
    }

    // Setup block. `setupFunction()` reads `ctx` / `threads` from the
    // active `agencyStore` ALS frame seeded by the caller (a
    // `runner.step` body, `runNode`'s top-level frame, or
    // `runBatch.runInBranchAlsFrame`). Tool dispatch by an LLM also runs
    // inside the issuing `runner.step` frame, so a frame is always
    // active here.
    const setupStmts: TsNode[] = [
      ts.constDecl("__setupData", $(ts.id("setupFunction")).call([ts.runtime.run]).done()),

      ts.setupEnv({
        stack: $(ts.id("__setupData")).prop("stack").done(),
        step: $(ts.id("__setupData")).prop("step").done(),
        self: $(ts.id("__setupData")).prop("self").done(),
        ctx: ts.runtime.ctx,
      }),

      // Claim site: this function just pulled its frame via
      // setupFunction. A mismatched claim on resume replay is a frame
      // desync and throws (see claimFrameForScope).
      ts.raw(
        `claimFrameForScope(__stack, ${JSON.stringify(functionName)}, ${JSON.stringify(this.moduleId)}, __run.log);`,
      ),

      // Ensure this module's globals are initialized on the
      // current per-scope view. Runs BEFORE this function's own
      // `withAlsFrame` wrap, but the caller's ALS frame is still
      // active (every entry to a generated function body comes from
      // a Runner step body, runNode's top-level frame, or a fork
      // branch frame — all of which seed `globals`). Reading via
      // `__globals()!` means a branch checks its own clone — whose
      // `initializedModules` set was snapshotted at fork time — so
      // already-initialized modules skip init without touching the
      // canonical store.
      ts.if(
        ts.raw(`!__run.globals.isInitialized(${JSON.stringify(this.moduleId)})`),
        ts.await(ts.call(ts.id("__initializeGlobals"), [ts.runtime.run])),
      ),

      ts.time("__funcStartTime"),
    ];

    // Every parameter is stored here, before any step, so a checkpoint
    // taken at function entry has a complete frame.
    setupStmts.push(...this.storeArguments(parameters, !!opts.storeOnFirstEntry));
    setupStmts.push(...this.takeArgOverrides(parameters));

    // Create runner for step execution. `threads` is read directly from
    // the setup-function result, which now resolves it from the active
    // ALS frame instead of an `__state` positional.
    setupStmts.push(
      ts.raw(
        `const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: ${JSON.stringify(this.moduleId)}, scopeName: ${JSON.stringify(functionName)}, stack: __run.stack, threads: __setupData.threads });`,
      ),
    );

    // A function does not pin a checkpoint when it starts. Pinned
    // checkpoints are never evicted, and each one copies the whole state
    // stack and the globals, so pinning on every call cost too much. A
    // rejected interrupt reads `ctx.getResultCheckpoint()`, which is
    // undefined unless a TypeScript scope pinned one, and the failure then
    // carries no checkpoint.

    // Try/catch wrapping the body, with finally to always pop the state stack.
    // Step 0 runs once and is skipped by a resume whose counter is past it.
    // It checks the `!` parameters (a validator claims a frame, so it must
    // not run again on a resume), sets the destructive flag after the
    // checks so a refused argument leaves destructiveRan false, and fires
    // onFunctionStart.
    const onFunctionStartHook: TsNode[] = [
      ts.runnerHookStep({
        id: 0,
        body: [
          ...this.checkParamsCall(functionName, parameters),
          this.tracking.init(!!opts.inDestructiveFunction),
          ts.callHook("onFunctionStart", {
            functionName: ts.str(functionName),
            args: ts.obj(argsObj),
            moduleId: ts.str(this.moduleId),
          }),
        ],
      }),
    ];
    if (opts.finalize.decl !== undefined) {
      setupStmts.push(opts.finalize.decl);
    }
    setupStmts.push(
      ts.tryCatch(
        ts.statements([
          ...hoistedAliases,
          // Body-level ALS frame (defense-in-depth). Today every
          // callback site re-seeds ALS via Runner.runInScope, but the
          // wrap closes the gap for code that runs between steps and
          // makes the per-scope frame contract explicit.
          //
          // `stack:` carries the StateStack (not the current State
          // frame) — matches what the now-pruned `const __stateStack =
          // __setupData.stateStack;` line used to bind, so
          // `__stateStack()` reads inside the wrap return a real
          // StateStack rather than a per-frame State.
          ts.withAlsFrame({
            ctx: ts.id("__ctx"),
            stack: $(ts.id("__setupData")).prop("stateStack").done(),
            threads: $(ts.id("__setupData")).prop("threads").done(),
            body: [...onFunctionStartHook, ...bodyCode],
          }),
          ts.raw("runner.refuseSkippedCalls(__run);"),
          // if (runner.halted) { if (isFailure(runner.haltResult)) { <stamp>; }
          //   return runner.haltResult; }
          // The stamp expression comes from DestructiveTracking; the halt
          // check / return around it is general function-exit control flow.
          ts.if(
            ts.prop(ts.id("runner"), "halted"),
            ts.statements([
              ts.if(
                ts.call(ts.id("isFailure"), [ts.prop(ts.id("runner"), "haltResult")]),
                ts.statements([this.tracking.exitStamp()]),
              ),
              ts.return(ts.prop(ts.id("runner"), "haltResult")),
            ]),
          ),
        ]),
        ts.raw(
          renderFunctionCatchFailure.default({
            functionName: JSON.stringify(functionName),
            abortReturn: opts.finalize.abortReturn,
          }),
        ),
        "__error",
        // finally block: release this function's own frame and conditionally
        // fire onFunctionEnd. By identity, not a top-of-stack pop: another
        // scope may be running on the same stack (StateStack.release).
        ts.statements([
          ts.raw("__run.stack.release(__stack)"),
          ts.if(
            ts.id("__functionCompleted"),
            ts.callHook("onFunctionEnd", {
              functionName: ts.str(functionName),
              timeTaken: $(ts.id("performance"))
                .prop("now")
                .call()
                .minus(ts.id("__funcStartTime"))
                .done(),
            }),
          ),
        ]),
      ),
    );

    return setupStmts;
  }

  private processFunctionDefinition(node: FunctionDefinition): TsNode {
    this.scopes.push({ type: "function", functionName: declaredName(node.functionName) });
    this._sourceMapBuilder.enterScope(this.moduleId, declaredName(node.functionName));
    const functionName = declaredName(node.functionName);
    const { parameters } = node;

    const prevDestructive = this.scopes.inDestructiveFunction;
    this.scopes.inDestructiveFunction = !!node.markers?.destructive;
    // Hoist body-local type aliases to the function's outer scope so
    // every runner.step closure can reference the generated zod schemas.
    const hoistedAliases = this.hoistBodyTypeAliases(node.body);
    const compiledFinalize = this.finalize.compileScope({
      body: node.body,
      scopeName: functionName,
      errorVar: "__error",
      // Body steps occupy substep ids 1..N — id 0 is reserved for the
      // onFunctionStart hook (wrapped in `runner.hook` for substep-counter
      // idempotency on resume).
      compileBodyRest: (rest) => this.processBodyAsParts(rest, 1),
    });
    this.scopes.inDestructiveFunction = prevDestructive;
    this.scopes.pop();

    // Build function params from the source signature. The legacy
    // trailing `__state: InternalFunctionState | undefined` positional
    // is gone — `ctx` / `threads` / `stateStack` flow through ALS.
    const fnParams: TsParam[] = parameters.map((p) => {
      const baseType = p.typeHint ? formatTypeHintTs(p.typeHint) : "any";
      if (p.defaultValue) {
        return {
          name: p.name,
          typeAnnotation: `${baseType} | typeof __UNSET`,
          defaultValue: ts.id("__UNSET"),
        };
      }
      return { name: p.name, typeAnnotation: baseType };
    });

    // Every generated function takes the run it is called under first.
    fnParams.unshift({ name: "__run", typeAnnotation: "__Run" });

    const implName = `__${functionName}_impl`;
    const setupStmts = this.buildFunctionBody({
      functionName,
      parameters,
      bodyCode: compiledFinalize.bodyCode,
      hoistedAliases,
      inDestructiveFunction: !!node.markers?.destructive,
      storeOnFirstEntry: (node.decorators ?? []).length > 0,
      finalize: compiledFinalize,
    });

    const funcDecl = ts.functionDecl(implName, fnParams, ts.statements(setupStmts), {
      async: true,
    });
    const paramChecks = this.paramChecksDecl(functionName, parameters);

    // Build AgencyFunction.create() params metadata
    // Include all params (including block-typed) so .partial() can bind them by name.
    // Block-typed (and any function-typed) params are separately excluded
    // from the tool schema (buildToolDefinition); the `isFunctionTyped`
    // flag is forwarded so the runtime backstop (validateForLLM) can
    // re-check tool arrays it cannot see statically.
    // `aliases` is written only when a parameter has some, so the generated
    // code of a program without aliases is unchanged.
    const paramNodes = parameters.map((p) => {
      const fields: Record<string, TsNode> = {
        name: ts.str(p.name),
        hasDefault: ts.bool(!!p.defaultValue),
        defaultValue: ts.id("undefined"),
        variadic: ts.bool(!!p.variadic),
        isFunctionTyped: ts.bool(isFunctionTyped(p)),
        acceptsResult: ts.bool(paramAcceptsFailure(p)),
      };
      if (p.aliases) {
        fields.aliases = ts.arr(p.aliases.map((alias) => ts.str(alias)));
      }
      return ts.obj(fields);
    });

    // Build tool definition (Zod schema)
    const toolDef = this.buildToolDefinition(node);

    const createProps: Record<string, TsNode> = {
      name: ts.str(functionName),
      module: ts.str(this.moduleId),
      sourceFile: ts.id("__sourceFile"),
      fn: ts.id(implName),
      params: ts.arr(paramNodes),
      toolDefinition: toolDef,
      exported: ts.bool(!!node.exported),
    };
    // What a call returns, for a tool picker that shows a result's fields.
    // Emitted only for an exported def with a type to show, so the
    // generated code of every other def is unchanged.
    const returnSchema = this.returnSchemaFor(node);
    if (returnSchema !== null) {
      createProps.returnSchema = returnSchema;
    }
    // Carry the markers so the tool loop and MCP adapter can read them off
    // the registered AgencyFunction. Emitted only when at least one is set.
    const markerKeywords = markerKeywordsOf(toolMarkersOf(node));
    if (markerKeywords.length > 0) {
      const markerProps = Object.fromEntries(
        markerKeywords.map((keyword) => [keyword, ts.bool(true)]),
      );
      createProps.markers = ts.obj(markerProps);
    }
    // What the function's own @capabilities tag names, checked against the
    // run's host at every entry (lib/runtime/capabilities.ts). Emitted only
    // when the tag names something.
    const { capabilities } = readCapabilities(node.tags);
    if (capabilities.length > 0) {
      createProps.capabilities = ts.arr(capabilities.map((capability) => ts.str(capability)));
    }
    const createCall = $.id("__AgencyFunction")
      .prop("create")
      .call([ts.obj(createProps), ts.id("__toolRegistry")])
      .done();

    const constDecl = ts.varDecl("const", functionName, createCall);
    // JS-export the callable wrapper unconditionally so cross-file imports
    // (including `import test`) link even when the function is not Agency-
    // `export`ed. Agency-level visibility is enforced at import resolution
    // (assertImportable) and in the docs generator; the `exported` metadata
    // on AgencyFunction.create above still records the true visibility.
    const exportedConst = ts.export(constDecl);

    return ts.statements([...paramChecks, funcDecl, exportedConst]);
  }

  private processStatement(node: AgencyNode): TsNode {
    if (node.type === "functionCall") {
      return this.processFunctionCallAsStatement(node);
    }
    return this.processNode(node);
  }

  private interruptTemplateArgs(effect: string, message: string, data: string, origin: string) {
    return {
      effect: JSON.stringify(effect),
      message,
      data,
      origin: JSON.stringify(origin),
    };
  }

  private buildInterruptReturnStructured(
    effect: string,
    messageExpr: string,
    dataExpr: string,
  ): TsNode {
    const origin = moduleIdToOrigin(this.moduleId);
    const opts = this.checkpointOpts();
    return ts.raw(
      renderInterruptReturn.default({
        ...this.interruptTemplateArgs(effect, messageExpr, dataExpr, origin),
        nodeContext: this.scopes.current().type === "node",
        interruptIdKey: `__interruptId_${this.steps.joined("_")}`,
        ...opts,
      }),
    );
  }

  private extractInterruptFields(node: InterruptStatement): {
    effect: string;
    messageExpr: string;
    dataExpr: string;
  } {
    return {
      effect: node.effect,
      messageExpr:
        node.arguments && node.arguments.length > 0
          ? this.str(this.processCallArg(node.arguments[0]))
          : '""',
      dataExpr:
        node.arguments && node.arguments.length > 1
          ? this.str(this.processCallArg(node.arguments[1]))
          : "{}",
    };
  }

  private isInterruptExpression(node: AgencyNode): boolean {
    return node.type === "interruptStatement";
  }

  private processInterruptStatement(node: InterruptStatement): TsNode {
    const { effect, messageExpr, dataExpr } = this.extractInterruptFields(node);
    return this.buildInterruptReturnStructured(effect, messageExpr, dataExpr);
  }

  /** The name of a `const` a statement keeps its value in. Handler-body
   *  statements share one scope, so those get a unique name. */
  private statementTemp(name: string): string {
    return this.insideHandlerBody ? `${name}_${this.handlerFuncResultCounter++}` : name;
  }

  private processFunctionCallAsStatement(node: FunctionCall): TsNode {
    if (node.functionName === "_emit") {
      return this.processFunctionCall(node);
    }

    // `throw(...)` lowers to a `throw new Error(...)` *statement*, not
    // an expression. Skip the interrupt-result wrapper below — it
    // would try to assign the throw to `const __funcResult = ...`,
    // which esbuild rejects (`Unexpected "throw"`).
    if (node.functionName === "throw") {
      return this.processFunctionCall(node);
    }

    const callNode = this.processFunctionCall(node);
    const scope = this.scopes.current();

    if (this.names.shouldHandleInterrupts(node.functionName) && scope.type !== "global") {
      // Bind the result to a temp and emit the shared interrupt
      // guard (assignmentInterruptGuard owns the handler-body-throw vs
      // halt dispatch and the node-vs-function halt shape).
      const tempVar = this.statementTemp("__funcResult");
      const guard = this.assignmentInterruptGuard(ts.id(tempVar), {
        bindOnAborted: false,
      });
      return ts.statements([ts.constDecl(tempVar, callNode), ...(guard ? [guard] : [])]);
    }

    return callNode;
  }

  /**
   * What a call compiles to. Every place that needs to know asks here, so
   * the decision is made once.
   *
   * Only a `dispatch` call goes through the runtime's `__call`, and so only
   * that kind can give back tags with its value (`compileValue`).
   */
  private callKind(node: FunctionCall): CallKind {
    const name = node.functionName;
    if ((name === "fork" || name === "race") && node.block) return "fork";
    if (name === "failure" && this.scopes.current().type === "function") return "failure";
    if (name === "throw") return "throw";
    if (name === "_emit") return "emit";
    if (name === OBJECT_REST_FN) return "objectRest";
    if (name === "llm") return "llm";
    if (this.names.isGraphNode(name)) return "graphNode";
    if (this.isHostFunctionCall(node)) return "host";
    return this.isDirectCall(node, mapFunctionName(name)) ? "direct" : "dispatch";
  }

  /** A call the expected-function lowering wrote (`buildHostFunctionCall`). */
  private isHostFunctionCall(node: FunctionCall): boolean {
    const hostCalls: string[] = Object.values(HOST_FUNCTION_CALLS);
    return node.synthetic === true && hostCalls.includes(node.functionName);
  }

  /**
   * True for a call that is emitted as a plain JavaScript call: a
   * `__`-prefixed helper or a DIRECT_CALL_FUNCTIONS name.
   *
   * A `__` name that resolved to a local or a parameter is not a helper:
   * it is a compiler temporary holding a function value (the async
   * lowering snapshots a callee that way), so it is dispatched like any
   * other call through a local. A DIRECT_CALL_FUNCTIONS name stays a
   * direct call whatever the scope says, as it always has.
   */
  private isDirectCall(node: FunctionCall, functionName: string): boolean {
    const callsFrameValue = node.scope === "local" || node.scope === "args";
    return (
      (functionName.startsWith("__") && !callsFrameValue) ||
      this.names.isDirectCallFunction(functionName)
    );
  }

  private processFunctionCall(node: FunctionCall): TsNode {
    const kind = this.callKind(node);
    if (kind === "fork") {
      return this.processForkCall(node);
    }

    if (kind === "failure") {
      // The options object is injected by position, so the call must always
      // reach it at the same arity. A user-written `failure(msg)` pads the
      // data slot with null, which failure() turns into {}. Without the pad, a
      // two-argument failure would put the user's data where the options
      // belong and lose its checkpoint, which breaks resume from that line.
      const scope = this.scopes.current() as FunctionScope;
      if (node.arguments.some((arg) => arg.type === "splat")) {
        // AG2017 refuses this. The throw is the backstop: a splat's width is
        // unknown, so there is no arity to pad to.
        throw new Error("failure() cannot take a splat: the injected options are positional");
      }
      const argNodes: TsNode[] = node.arguments.map((arg) => this.processCallArg(arg));
      const message = argNodes[0] ?? ts.raw("null");
      const data = argNodes[1] ?? ts.raw("null");
      return ts.call(ts.id("failure"), [
        message,
        data,
        ts.raw(
          // Strict accessor — emitted inside the function body's
          // withAlsFrame wrap. See processTryExpression above for the
          // sibling shape.
          `{ checkpoint: __run.ctx.getResultCheckpoint(), functionName: ${JSON.stringify(scope.functionName)}, args: __stack.args }`,
        ),
      ]);
    }

    if (kind === "throw") {
      // throw("message") → throw new Error("message")
      const argNodes: TsNode[] = node.arguments.map((arg) => this.processCallArg(arg));
      const arg = argNodes.length > 0 ? argNodes[0] : ts.str("");
      return ts.throw(`new Error(${this.str(arg)})`);
    }

    if (kind === "emit") {
      const argNodes: TsNode[] = node.arguments.map((arg) => this.processCallArg(arg));
      const data = argNodes.length > 0 ? argNodes[0] : ts.id("undefined");
      // Wrap in `runner.hook(id, ...)` for substep-counter idempotency on
      // resume — without it, every resume cycle would re-fire onEmit.
      return ts.runnerHookStep({
        id: this.steps.currentId(),
        body: [ts.callHook("onEmit", data)],
      });
    }

    if (kind === "objectRest") {
      return ts.raw(this.buildObjectRestIIFE(node));
    }

    if (kind === "llm") {
      // Standalone llm() call (not assigned to variable)
      return this.processLlmCall(promptTarget("local"), this.scopes.returnType(), node);
    }

    if (kind === "graphNode") {
      if (this.scopes.current().type === "function") {
        throw new Error(
          `Cannot call graph node '${node.functionName}' from inside function '${(this.scopes.current() as any).functionName}'. Node transitions can only be made from within graph nodes.`,
        );
      }
      this.currentAdjacentNodes.push(node.functionName);
      this.functionsUsed.add(node.functionName);
      return this.generateNodeCallExpression(node);
    }

    return this.hostDirectOrDispatchCall(node, false);
  }

  /** A `host`, `direct` or `dispatch` call. With `withTags`, a dispatch
   *  call gives `[value, tags]` and not the value alone. */
  private hostDirectOrDispatchCall(node: FunctionCall, withTags: boolean): TsNode {
    this.functionsUsed.add(node.functionName);
    const callNode = this.generateFunctionCallExpression(node, "topLevelStatement", { withTags });

    const mappedName = mapFunctionName(node.functionName);
    const isBuiltinFunction = mappedName !== node.functionName;

    if (isBuiltinFunction) {
      return ts.await(callNode);
    }
    return callNode;
  }

  private generateFunctionCallExpression(
    node: FunctionCall,
    context: "valueAccess" | "functionArg" | "topLevelStatement",
    options?: { stateStack?: TsNode; withTags?: boolean },
  ): TsNode {
    const hostFunctionCall = this.buildHostFunctionCall(node);
    if (hostFunctionCall !== null) {
      return hostFunctionCall;
    }

    const functionName =
      context === "valueAccess" ? node.functionName : mapFunctionName(node.functionName);

    const shouldAwait = context !== "valueAccess";

    if (this.isDirectCall(node, functionName)) {
      return this.emitDirectFunctionCall(node, functionName, shouldAwait);
    }

    // Everything else goes through __call runtime dispatch
    return this.emitRuntimeDispatchCall(node, functionName, shouldAwait, options);
  }

  /**
   * Compile a call the expected-function lowering wrote into the body of an
   * `expected def` (`__hostEntry`, `__hostCall`, `__hostMissing`) into a
   * call on the run's context, which has the host. Null for any other call.
   * Only a call the lowering marked `synthetic` counts, so nothing a user
   * wrote can reach the host this way.
   */
  private buildHostFunctionCall(node: FunctionCall): TsNode | null {
    if (node.synthetic !== true) {
      return null;
    }
    const context = ts.prop(ts.runtime.run, "ctx");
    const args = node.arguments.map((argument) => this.processCallArg(argument));
    if (node.functionName === HOST_FUNCTION_CALLS.entry) {
      return ts.call(ts.prop(context, "hostEntry"), args);
    }
    if (node.functionName === HOST_FUNCTION_CALLS.missing) {
      return ts.call(ts.prop(context, "hostMissing"), args);
    }
    if (node.functionName === HOST_FUNCTION_CALLS.call) {
      const wrapsResult = ts.bool(this.hostValueIsWrapped());
      return ts.await(
        ts.call(ts.prop(context, "hostCall"), [ts.runtime.run, ...args, wrapsResult]),
      );
    }
    return null;
  }

  /** Whether the expected function being compiled returns a `Result`, so
   *  the runtime wraps the host's value in `success`. Decided here and not
   *  in the lowering, which runs in the parser and cannot resolve a type
   *  alias. The type checker reports a `mixed` return type first (AG2025). */
  private hostValueIsWrapped(): boolean {
    const hostReturn = hostReturnOf(this.scopes.returnType(), this.scopes.visibleTypeAliasesFull());
    if (hostReturn === "mixed") {
      const { code, message } = DIAGNOSTICS.expectedReturnMixesResult;
      throw new Error(`${code}: ${renderMessage(message, { name: this.scopes.currentName() })}`);
    }
    return hostReturn === "result";
  }

  private emitRuntimeDispatchCall(
    node: FunctionCall,
    functionName: string,
    shouldAwait: boolean,
    options?: { stateStack?: TsNode; withTags?: boolean },
  ): TsNode {
    const descriptor = this.buildCallDescriptor(node);
    const callee = this.dispatchCallee(node, functionName);

    const callExpr = ts.runtimeCall({ callee, descriptor, withTags: options?.withTags });

    // Async-fork sites need the branch's isolated stack visible to the
    // callee (so its checkpoints/handlers/etc. push/pop on the branch
    // stack rather than the parent's). Install a fresh ALS frame
    // inline at the call site that overrides `stack`; the callee picks
    // it up via `getRuntimeContext()`.
    if (options?.stateStack) {
      // The caller does not wait for this call, so the run is a detached
      // copy: nothing is counted against the caller's run.
      const frame = ts.call(ts.id("__detachedRun"), [
        ts.runtime.run,
        ts.obj([ts.set("stack", options.stateStack)]),
      ]);
      // The call is built inside an arrow that declares `__run`, so it is
      // handed the run with the branch's stack.
      const wrapped = ts.call(ts.id("__withRun"), [
        frame,
        ts.arrowFn([{ name: "__run" }], callExpr),
      ]);
      return shouldAwait ? ts.await(wrapped) : wrapped;
    }

    return shouldAwait ? ts.await(callExpr) : callExpr;
  }

  /** The function a dispatch call calls: a name, or a variable that holds
   *  a function. */
  private dispatchCallee(node: FunctionCall, functionName: string): TsNode {
    const calleeBlockFrameVar =
      node.scope === "block" || node.scope === "blockArgs"
        ? this.scopes.blockFrameVar(node.blockDepth ?? 0)
        : undefined;
    return node.scope
      ? ts.scopedVar(functionName, node.scope, this.moduleId, calleeBlockFrameVar)
      : ts.id(functionName);
  }

  /**
   * The two parts of the call in `secret KEY = env(config.name)`: the
   * function, and the record of its arguments. The runtime is given both
   * and makes the call itself, so it can save the arguments and call with
   * the saved copy (lib/runtime/secrets.ts).
   *
   * The record has no tags. It is saved in the checkpoint and used again
   * on every resume, and a tag on an argument would not be.
   */
  private secretCallInGlobalInit(node: FunctionCall): { callee: TsNode; descriptor: TsNode } {
    if (this.callKind(node) !== "dispatch") {
      throw new Error(
        `A secret must be the result of a call to an Agency function or an imported function. ` +
          `${node.functionName} is not one.`,
      );
    }
    this.insideGlobalInit = true;
    try {
      this.functionsUsed.add(node.functionName);
      return {
        callee: this.dispatchCallee(node, mapFunctionName(node.functionName)),
        descriptor: this.buildCallDescriptor(node, { argTags: false }),
      };
    } finally {
      this.insideGlobalInit = false;
    }
  }

  /**
   * Emit a plain direct function call: `f(arg1, arg2, blockArg?)`.
   * Context-injected builtins reuse this with `prependArgs =
   * [__ctx]`; the registry lookup at the call site is what marks the
   * intent, no separate method needed.
   */
  private emitDirectFunctionCall(
    node: FunctionCall,
    functionName: string,
    shouldAwait: boolean,
    prependArgs: TsNode[] = [],
  ): TsNode {
    const argNodes: TsNode[] = [
      ...prependArgs,
      ...node.arguments.map((a) => this.processCallArg(a)),
    ];

    if (node.block) {
      argNodes.push(this.processBlockArgument(node));
    }

    const call = $.id(functionName).call(argNodes).done();
    const awaited = shouldAwait ? ts.await(call) : call;
    if (functionName !== "success") {
      return awaited;
    }
    const first = node.arguments[0];
    const value = first === undefined || first.type === "splat" ? undefined : first;
    return this.tags.success(awaited, value?.type === "namedArgument" ? value.value : value);
  }

  /**
   * Build a CallType descriptor TsNode for an Agency function call.
   * Determines whether to emit positional or named call type based on arguments.
   */
  private buildCallDescriptor(
    node: Pick<FunctionCall, "arguments" | "block">,
    options: { argTags: boolean } = { argTags: true },
  ): TsNode {
    const args = node.arguments;
    const hasNamedArgs = args.some((a) => a.type === "namedArgument");

    // A trailing block must always bind to the function's last
    // (block-typed) parameter, not be positionally appended after
    // omitted optional args. Emit a "named" descriptor so the
    // runtime's blockArg binding (resolveNamed) kicks in — otherwise
    // `f() as { ... }` would push the block at index 0 and bind it
    // to the first parameter.
    if (hasNamedArgs || node.block) {
      // Named call: { type: "named", positionalArgs: [...], namedArgs: {...} }
      const positionalNodes: TsNode[] = [];
      const namedEntries: Record<string, TsNode> = {};

      for (const arg of args) {
        if (arg.type === "namedArgument") {
          namedEntries[arg.name] = this.processNode(arg.value as AgencyNode);
        } else {
          positionalNodes.push(this.processCallArg(arg));
        }
      }

      // Pass any trailing block as a dedicated descriptor field so
      // the runtime can bind it to the last (block) parameter — see
      // CallType.blockArg in lib/runtime/agencyFunction.ts. Without
      // this, `f(name: val) as { ... }` would drop the block on the
      // floor and the runtime would report a missing-arg error.
      const descriptor: Record<string, TsNode> = {
        type: ts.str("named"),
        positionalArgs: ts.arr(positionalNodes),
        namedArgs: ts.obj(namedEntries),
      };
      if (node.block) {
        descriptor.blockArg = this.processBlockArgument(node);
      }
      const tags = options.argTags ? this.tags.callTags(args) : null;
      if (tags !== null) {
        descriptor.tags = tags;
      }
      return ts.obj(descriptor);
    }

    // No named args and no block on this call (the branch above handled
    // those), so every argument is positional. processResolvedArgs is the
    // one place that decides reference-vs-call for functionCall arguments;
    // this loop used to be a hand-copy of it and drifted (the fork/race
    // guard landed in one and not the other). The filter is a checked
    // narrowing of the branch invariant, not a cast - if a namedArgument
    // ever reached here it would be dropped by the predicate instead of
    // silently miscompiled as a positional value.
    const positionalArgs = args.filter(
      (arg): arg is Expression | SplatExpression => arg.type !== "namedArgument",
    );
    const argNodes = this.processResolvedArgs(positionalArgs);
    const descriptor: Record<string, TsNode> = {
      type: ts.str("positional"),
      args: ts.arr(argNodes),
    };
    const tags = options.argTags ? this.tags.callTags(positionalArgs) : null;
    if (tags !== null) {
      descriptor.tags = tags;
    }
    return ts.obj(descriptor);
  }

  private processForkCall(node: FunctionCall): TsNode {
    const mode = node.functionName === "fork" ? "all" : "race";
    const block = node.block!;
    const paramName = block.params[0]?.name ?? "_";
    const id = this.steps.currentId();

    // Pull off the `shared: true` named argument if present. Defaults
    // to false (each branch isolates its globals + active-thread
    // pointer). When the user writes `fork(items, shared: true)` or
    // `race(items, shared: true)` they opt back into pointer-sharing
    // — used for cooperative-worker patterns where branches really do
    // want to mutate the same global state. Any other named arg is a
    // user error and gets reported.
    let sharedNode: TsNode = ts.bool(false);
    // The one branch that writes to the parent's active thread. A field the
    // `async` lowering sets on the fork it synthesizes, never a named
    // argument, so no program can claim the conversation for an arm of a
    // fork it wrote. See FunctionCall.mainThread.
    const mainThreadNode: TsNode =
      node.mainThread === undefined ? ts.id("undefined") : ts.num(node.mainThread);
    const positionalArgs: typeof node.arguments = [];
    for (const arg of node.arguments) {
      if (arg.type === "namedArgument") {
        if (arg.name !== "shared") {
          throw new Error(
            `${node.functionName}(): unknown named argument '${arg.name}'. Only 'shared: true' is supported.`,
          );
        }
        sharedNode = this.processCallArg(arg);
      } else {
        positionalArgs.push(arg);
      }
    }

    const itemsNode =
      positionalArgs.length > 0 ? this.processCallArg(positionalArgs[0]) : ts.arr([]);

    const blockName = this.steps.nextBlockName();
    const parentScopeName = this.scopes.currentName();
    // Track that we're now generating code inside a fork-block body so
    // any nested fork can carry parent block args forward. Capture the
    // depth value the inner fork will see, then increment for the body
    // walk and restore after.
    const isNestedInForkBlock = this.steps.isNestedInForkBlock();
    this.steps.enterForkBlock();
    this.scopes.push({ type: "block", blockName });
    this._sourceMapBuilder.enterBlockScope(this.moduleId, blockName, this.steps.snapshot().length);
    const bodyParts = this.compileBlockBody(block, () => this.processBodyAsParts(block.body));
    this._sourceMapBuilder.exitBlockScope();
    this.scopes.pop();
    this.steps.exitForkBlock();

    const bodyStr = bodyParts.map((n) => printTs(n, 1)).join("\n");

    const blockSetupCode = renderForkBlockSetup.default({
      paramName,
      paramNameQuoted: JSON.stringify(paramName),
      moduleId: JSON.stringify(this.moduleId),
      scopeName: JSON.stringify(blockName),
      frameVar: `__bframe_${blockName}`,
      body: bodyStr,
      isNested: isNestedInForkBlock,
    });

    const blockFn = ts.arrowFn(
      [
        { name: "__run" },
        { name: "__forkItem" },
        { name: "__forkIndex" },
        { name: "__forkBranchStack" },
      ],
      ts.statements([ts.raw(blockSetupCode)]),
      { async: true },
    );

    return $(ts.id("runner"))
      .prop("fork")
      .call([
        ts.num(id),
        ts.runtime.run,
        itemsNode,
        blockFn,
        ts.str(mode),
        // `runner.fork` pushes branch frames onto the current StateStack.
        ts.runtime.stateStack,
        // Trailing `shared` boolean — defaults to false (isolated).
        // Forwarded as `RunBatchOpts.shareGlobals = shared`. Threads
        // stay branch-local regardless (concurrent push/pop on a
        // shared activeStack would corrupt the conversation).
        sharedNode,
        // Trailing `mainThread` index, or undefined for no such arm.
        mainThreadNode,
      ])
      .await()
      .done();
  }

  private generateNodeCallExpression(node: FunctionCall): TsNode {
    const functionName = mapFunctionName(node.functionName);
    const targetNode = this.compilationUnit.graphNodes.find((n) => n.nodeName === functionName);
    const resolvedArgs = resolveNamedArgs(node, targetNode?.parameters, true);
    const argNodes = this.processResolvedArgs(resolvedArgs);

    let dataNode: TsNode;
    if (targetNode && targetNode.parameters.length > 0) {
      const entries: Record<string, TsNode> = {};
      const fields: { name: string; value: Expression }[] = [];
      targetNode.parameters.forEach((p, i) => {
        // A goto may omit trailing arguments: leave the key out of data
        // so the node body sees undefined and applies its default.
        // (Emitting argNodes[i] blindly put undefined into the IR and
        // crashed the printer.) Only TRAILING omissions can reach here —
        // AG6039 rejects a required parameter after a defaulted one, so
        // a missing slot always belongs to a defaulted parameter.
        if (argNodes[i] !== undefined) {
          entries[p.name] = argNodes[i];
          const passed = resolvedArgs[i];
          if (passed.type !== "splat") {
            fields.push({ name: p.name, value: passed });
          }
        }
      });
      dataNode = this.tags.record(ts.obj(entries), fields);
    } else if (argNodes.length > 0) {
      const entries = $(ts.id(`__${functionName}NodeParams`))
        .map(ts.raw(`(k, i) => [k, [${argNodes.map((n) => this.str(n)).join(", ")}][i]]`))
        .done();
      dataNode = ts.methodCall(ts.id("Object"), "fromEntries", [entries]);
    } else {
      dataNode = ts.obj({});
    }

    const goToArgs = ts.obj({
      messages: ts.runtime.threads,
      ctx: ts.runtime.ctx,
      data: dataNode,
      // The next node runs under the run the graph was started under.
      run: ts.raw("__state.run"),
    });

    return ts.statements([
      // Work out the arguments first. One of them can pause, and the resume
      // needs the node's frame to come back to this line.
      ts.constDecl("__next", ts.goToNode(functionName, goToArgs)),
      // Release the node's own frame before transitioning, since the node is
      // not re-entered on resume. `__stack` is the node's frame because a
      // `goto` inside a block is refused (AG1036).
      ts.raw("__run.stack.release(__stack)"),
      ts.functionReturn(ts.id("__next")),
    ]);
  }

  private processGraphNode(node: GraphNodeDefinition): TsNode {
    this.scopes.push({ type: "node", nodeName: declaredName(node.nodeName) });
    this._sourceMapBuilder.enterScope(this.moduleId, declaredName(node.nodeName));
    const nodeName = declaredName(node.nodeName);
    const { body, parameters } = node;
    this.adjacentNodes[nodeName] = [];
    this.currentAdjacentNodes = [];
    this.isInsideGraphNode = true;

    for (const stmt of body) {
      if (stmt.type === "functionCall" && this.names.isGraphNode(stmt.functionName)) {
        throw new Error(
          `Call to graph node '${stmt.functionName}' inside graph node '${nodeName}' must use goto or return, eg: goto ${stmt.functionName}(...)`,
        );
      }
    }

    // Hoist body-local type aliases to the outer arrow body so every
    // runner.step closure can reference the generated zod schemas.
    const hoistedAliases = this.hoistBodyTypeAliases(body);

    // Body steps occupy substep ids 1..N. Id 0 is the start hook
    // (`nodeStartHook`, wrapped in runner.hook for idempotency on
    // resume). onNodeEnd sits at id N+1.
    const bodyCode = this.processBodyAsParts(body, 1);
    const onNodeEndId = bodyCode.length + 1;

    this.adjacentNodes[nodeName] = [...this.currentAdjacentNodes];
    this.isInsideGraphNode = false;
    this.scopes.pop();
    // Build the arrow function body
    const stmts: TsNode[] = [
      ts.constDecl(
        "__setupData",
        $(ts.id("setupNode"))
          .call([ts.obj({ state: ts.runtime.state })])
          .done(),
      ),
      // The run the graph was started under. The graph engine calls a node
      // with its state only, so the run rides on the state.
      ts.constDecl("__run", $(ts.id("__setupData")).prop("run").done()),

      ts.setupEnv({
        stack: $(ts.id("__setupData")).prop("stack").done(),
        step: $(ts.id("__setupData")).prop("step").done(),
        self: $(ts.id("__setupData")).prop("self").done(),
        // `runNode` (and the resume / rewind variants) install the
        // top-level `agencyStore` frame before `graph.run` invokes
        // this node body.
        ctx: ts.runtime.ctx,
      }),

      // Pass `threads` explicitly so the Runner's ALS frame is seeded
      // with the per-node ThreadStore that `setupNode` reconstituted
      // from `stack.threads` JSON (or created fresh). `__threads()`
      // accessors emitted inside step bodies will then resolve to this
      // same store via `Runner.runInScope`.
      // Claim site: this node just pulled its frame via setupNode. A
      // mismatched claim on resume replay is a frame desync and throws.
      ts.raw(
        `claimFrameForScope(__stack, ${JSON.stringify(nodeName)}, ${JSON.stringify(this.moduleId)}, __run.log);`,
      ),

      ts.raw(
        `const runner = new Runner(__ctx, __stack, { nodeContext: true, state: __stack, moduleId: ${JSON.stringify(this.moduleId)}, scopeName: ${JSON.stringify(nodeName)}, stack: __run.stack, threads: __setupData.threads });`,
      ),
      ...hoistedAliases,
    ];

    // Param assignments (only when not resuming). A parameter default
    // applies whenever the incoming data slot is undefined — this is the
    // ONE site every invocation path funnels through (the exported
    // wrapper, direct runs, and graph transitions all deliver arguments
    // via __state.data), so defaults work identically for all of them.
    // (On the wrapper path the wrapper's own TS default fills data first,
    // so this ternary is a no-op there; it is what makes goto work.)
    //
    // Deliberately `undefined`, NOT the __UNSET sentinel def functions
    // use: node arguments cross a serialization boundary (checkpoints,
    // resume) where a module-level sentinel would not survive, and a
    // missing object key reads as undefined naturally. Edge-semantic
    // consequence, matching JS default parameters: explicitly passing
    // undefined/omitting both take the default, whereas a def's __UNSET
    // preserves an explicit undefined. null does NOT take the default.
    // The parameter defaults run inside the guarded callable below, after
    // the host check: a default is an expression and may call a function.
    const entryStmts: TsNode[] = [];
    if (parameters.length > 0) {
      const paramStmts: TsNode[] = parameters.map((p) => {
        const incoming = $(ts.runtime.state).prop("data").prop(p.name).done();
        const value = p.defaultValue
          ? ts.ternary(
              ts.binOp(incoming, "===", ts.id("undefined")),
              this.processNode(p.defaultValue),
              incoming,
            )
          : incoming;
        return ts.assign($(ts.stack("args")).index(ts.str(p.name)).done(), value);
      });
      // The arguments arrive as the fields of `data`, with the tags the
      // `goto` put on them (generateNodeCallExpression).
      paramStmts.push(
        ts.if(ts.raw("__shadow.on"), ts.raw("__copyFieldTags(__stack.args, __state.data)")),
      );
      entryStmts.push(ts.if(ts.raw("!__state.isResume"), ts.statements(paramStmts)));
    }

    // Body wrapped in try-catch so node errors return failure instead
    // of crashing. onNodeStart at id 0 and onNodeEnd at id N+1 are both
    // wrapped in `runner.hook` for substep-counter idempotency on
    // resume. Callback bodies cannot raise interrupts (typechecker-
    // enforced via `checkCallbackBodyInterrupts`), so the hooks are
    // fire-and-forget. The post-body halted check covers ordinary
    // user-code interrupts.
    const guardedBody = ts.tryCatch(
      ts.statements([
        // Body-level ALS frame (defense-in-depth). The onNodeStart
        // hook and user body go inside the wrap. The post-body
        // halted check and onNodeEnd hook stay outside: the wrap's
        // inner callback may bare-`return` from `runner.halt(...)`
        // emissions, and we want the outer node arrow to keep
        // running into the halted check / onNodeEnd / final return.
        //
        // `stack:` carries the StateStack (not the current State
        // frame) — matches what the now-pruned `const __stateStack =
        // __state.ctx.stateStack;` line used to bind, so
        // `__stateStack()` reads inside the wrap return a real
        // StateStack rather than a per-frame State.
        ts.withAlsFrame({
          ctx: ts.id("__ctx"),
          stack: ts.raw("__ctx.stateStack"),
          threads: $(ts.id("__setupData")).prop("threads").done(),
          body: [this.nodeStartHook(nodeName, parameters), ...bodyCode],
        }),
        ts.raw("runner.refuseSkippedCalls(__run);"),
        ts.raw("if (runner.halted) return runner.haltResult;"),
        ts.runnerHookStep({
          id: onNodeEndId,
          body: [
            ts.callHook("onNodeEnd", {
              nodeName: ts.str(nodeName),
              data: ts.id("undefined"),
            }),
          ],
        }),
        ts.return(
          ts.obj({
            messages: ts.runtime.threads,
            data: ts.id("undefined"),
          }),
        ),
      ]),
      ts.statements([
        ts.if(ts.raw("__error instanceof RunControlSignal"), ts.statements([ts.throw("__error")])),
        // All aborts — cancellations (Esc / abort) AND guard trips — are a
        // single AgencyAbort carrying an AbortCause and must propagate
        // untouched rather than be logged + converted to a Failure here.
        // One rung replaces the old GuardExceededError + isAbortError
        // ladder. Mirrors the function catch template.
        ts.if(ts.raw("__error instanceof AgencyAbort"), ts.statements([ts.throw("__error")])),
        // Surface the underlying exception via logger + statelog
        // before converting to a Failure. Mirrors the function catch
        // template; see the recordAlwaysScoped bug in
        // https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
        ts.raw(
          `{
              const __errMsg = __error instanceof Error ? __error.message : String(__error);
              const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
              const __log = __createLogger(__ctx.logLevel, __ctx.host.settings);
              __log.error(\`Node ${nodeName} crashed: \${__errMsg}\`);
              if (__errStack) __log.error(__errStack);
              __run.log?.error?.({
                errorType: "runtimeError",
                message: __errMsg,
                functionName: ${JSON.stringify(nodeName)},
              });
            }`,
        ),
        ts.return(
          ts.obj({
            messages: ts.runtime.threads,
            data: ts.raw(`runtimeFailure(__error, { functionName: ${JSON.stringify(nodeName)} })`),
          }),
        ),
      ]),
      "__error",
    );

    // The host is checked before the body, in the one helper every callable
    // starts through (lib/runtime/capabilities.ts). A node the run's host
    // cannot serve returns the refusal as its result, the way the catch
    // below returns a crash.
    const { capabilities } = readCapabilities(node.tags);
    stmts.push(
      ts.return(
        ts.await(
          ts.call(ts.id("__enterCallable"), [
            ts.runtime.run,
            ts.str(nodeName),
            ts.arr(capabilities.map((capability) => ts.str(capability))),
            ts.arrowFn([{ name: "__run" }], ts.statements([...entryStmts, guardedBody]), {
              async: true,
            }),
            ts.arrowFn(
              [{ name: "__run" }, { name: "__failure" }],
              ts.statements([
                ts.return(ts.obj({ messages: ts.runtime.threads, data: ts.id("__failure") })),
              ]),
            ),
          ]),
        ),
      ),
    );

    const graphNode = $(ts.id("graph"))
      .prop("node")
      .call([
        ts.str(nodeName),
        ts.arrowFn([{ name: "__state", typeAnnotation: "GraphState" }], ts.statements(stmts), {
          async: true,
        }),
      ])
      .done();
    return ts.statements([...this.paramChecksDecl(nodeName, parameters), graphNode]);
  }

  /** Substep 0 of a node: the `!` parameter checks, as in a function's
   *  step 0, then the onNodeStart hook. A refused argument halts the node
   *  before the hook fires. */
  private nodeStartHook(nodeName: string, parameters: FunctionParameter[]): TsNode {
    return ts.runnerHookStep({
      id: 0,
      body: [
        ...this.checkParamsCall(nodeName, parameters),
        ts.callHook("onNodeStart", { nodeName: ts.str(nodeName) }),
      ],
    });
  }

  /** If the enclosing function/node has returnTypeValidated, wrap value in __validateType */
  private maybeWrapReturnValidation(valueNode: TsNode): TsNode {
    if (!this.scopes.returnTypeValidated()) return valueNode;
    const returnType = this.scopes.returnType();
    if (!returnType) return valueNode;
    return this.validateExpr(returnType, valueNode);
  }

  private processGotoStatement(node: GotoStatement): TsNode {
    if (!this.isInsideGraphNode) {
      throw new Error(`goto can only be used inside a node body`);
    }
    if (!this.names.isGraphNode(node.nodeCall.functionName)) {
      throw new Error(`goto target '${node.nodeCall.functionName}' is not a node`);
    }
    this.currentAdjacentNodes.push(node.nodeCall.functionName);
    this.functionsUsed.add(node.nodeCall.functionName);
    return this.generateNodeCallExpression(node.nodeCall);
  }

  private processReturnStatement(node: ReturnStatement): TsNode {
    // Bare return (no value)
    if (!node.value) {
      if (this.insideHandlerBody) return ts.return();
      if (this.scopes.current().type === "block") return ts.runnerHalt(ts.id("undefined"));
      if (this.isInsideGraphNode) return ts.nodeResult(ts.id("undefined"));
      return ts.functionReturn(ts.id("undefined"));
    }

    // Handler bodies use plain returns — no node/function wrapping
    if (this.insideHandlerBody) {
      return ts.return(this.processNode(node.value));
    }

    // Block bodies: halt the block's runner with the raw value
    if (this.scopes.current().type === "block") {
      if (this.isInterruptExpression(node.value)) {
        return this.processInterruptStatement(node.value as InterruptStatement);
      }
      // `return llm(...)` from a block: processLlmCall emits multiple
      // statements (assigning the result to __prompt), so we must hoist
      // them above the runnerHalt and pass the result var as the halt
      // value — wrapping the statements list directly in runnerHalt
      // would produce invalid TS like `runner.halt(stmt; stmt; ...)`.
      // Scope must be "block" so processLlmCall assigns into
      // `__bstack.locals.__prompt`, which is what `ts.self(...)`
      // resolves to inside a block (where `__self = __bstack.locals`).
      // The block's declared return type is unknown to the builder
      // (see ScopeManager.returnType comment), so processLlmCall falls
      // back to a string-typed structured-output schema.
      if (node.value.type === "functionCall" && node.value.functionName === "llm") {
        const llmNode = this.processLlmCall(
          promptTarget("block"),
          this.scopes.returnType(),
          node.value,
        );
        return ts.statements([llmNode, ts.runnerHalt(ts.self(DEFAULT_PROMPT_NAME))]);
      }
      if (this.isFinalizeInterceptedReturn(node.value)) {
        return this.finalize.interceptedReturn(this.processNode(node.value), (v) =>
          ts.runnerHalt(v),
        );
      }
      return this.returnWithTags(node.value, (value) => ts.runnerHalt(value));
    }

    if (this.isInsideGraphNode) {
      if (this.isInterruptExpression(node.value)) {
        return this.processInterruptStatement(node.value as InterruptStatement);
      }
      if (node.value.type === "functionCall" && node.value.functionName === "llm") {
        const llmNode = this.processLlmCall(
          promptTarget("local"),
          this.scopes.returnType(),
          node.value,
        );
        return ts.statements([
          llmNode,
          ts.nodeResult(this.maybeWrapReturnValidation(ts.self(DEFAULT_PROMPT_NAME))),
        ]);
      }
      const valueNode = this.processNode(node.value);
      if (this.isNodeTransition(node.value)) {
        return valueNode;
      }
      return ts.nodeResult(this.maybeWrapReturnValidation(valueNode));
    }

    if (this.isInterruptExpression(node.value)) {
      return this.processInterruptStatement(node.value as InterruptStatement);
    } else if (node.value.type === "functionCall" && node.value.functionName === "llm") {
      const llmNode = this.processLlmCall(
        promptTarget("local"),
        this.scopes.returnType(),
        node.value,
      );
      return ts.statements([
        llmNode,
        ts.functionReturn(this.maybeWrapReturnValidation(ts.self(DEFAULT_PROMPT_NAME))),
      ]);
    }
    if (this.isFinalizeInterceptedReturn(node.value)) {
      return this.finalize.interceptedReturn(this.processNode(node.value), (v) =>
        ts.functionReturn(this.maybeWrapReturnValidation(v)),
      );
    }
    return this.returnWithTags(node.value, (value) =>
      ts.functionReturn(this.maybeWrapReturnValidation(value)),
    );
  }

  /**
   * A function's or block's `return value`. The value is read with its
   * tags, the tags go to the call this body is the body of, and then the
   * body returns:
   *
   *     const [__value, __valueTags] = await __callWithTags(__run, readKey, { … });
   *     if (__shadow.on) __returnTags(__run.callRecord, __valueTags);
   *     return __value;
   */
  private returnWithTags(value: AgencyNode, makeReturn: (value: TsNode) => TsNode): TsNode {
    const compiled = this.compileValue(value);
    const lines = [...compiled.get];
    if (compiled.tags !== null) {
      lines.push(this.tags.returnLine(compiled.tags));
    }
    lines.push(makeReturn(compiled.value));
    return lines.length === 1 ? lines[0] : ts.statements(lines);
  }

  /** In a finalize-bearing scope, a direct-call return must stop at the
   *  finalize instead of passing an aborted result through (pass-through
   *  would silently skip the finalize). AG6036 guarantees a direct call
   *  is the only call-bearing return shape that reaches codegen here;
   *  `return llm(...)` hoists through its own path and cannot produce an
   *  AbortedResult. */
  private isFinalizeInterceptedReturn(value: AgencyNode): boolean {
    if (!this.finalize.isActive()) return false;
    return value.type === "functionCall" && value.functionName !== "llm";
  }

  private processAssignment(node: Assignment): TsNode {
    const result = this._processAssignmentInner(node);
    // If the type annotation has !, wrap the assigned value in __validateType
    // (or __validateChainRecursive if the type carries @validate tags). In
    // `obj.v: number! = 5` that is the field, not the whole object.
    if (node.validated && node.typeHint) {
      const target = this.assigns.lhs(
        node.scope!,
        node.variableName,
        node.accessChain,
        node.blockDepth ?? 0,
      );
      const validateStmt = ts.assign(target, this.validateExpr(node.typeHint, target));
      if (result.kind === "statements") {
        return ts.statementsPush(result, validateStmt);
      }
      return ts.statements([result, validateStmt]);
    }
    return result;
  }

  /** True when an assignment RHS can evaluate to a bubbled Interrupt[]
   * without any halt check of its own: a tryExpression anywhere in a binOp
   * tree. `__tryCall` and `__catchResult` both forward a non-Result value
   * unchanged, and `||`/`??` pass a (truthy, non-null) array through — so
   * `try f()`, `try f() catch v`, and `try f() || x` all deliver the raw
   * batch to the assignment. Plain functionCall RHS is handled by its own
   * richer branch (async fork setup etc.), not this predicate. */
  private rhsMayBubbleInterrupts(value: AgencyNode): boolean {
    if (value.type === "tryExpression") return true;
    if (value.type === "binOpExpression") {
      return (
        this.rhsMayBubbleInterrupts(value.left as AgencyNode) ||
        this.rhsMayBubbleInterrupts(value.right as AgencyNode)
      );
    }
    return false;
  }

  /** The propagation guards emitted after a sync assignment whose RHS is
   * a call (or a `try` expression that may deliver a callee's raw
   * result). Two markers can come back instead of a normal value, and
   * both must stop this scope:
   *
   * - an Interrupt[] — the callee paused; halt so the batch propagates,
   *   or throw inside a handler body, where interrupts are not allowed.
   * - an AbortedResult — the callee was aborted; this scope stops too and
   *   returns ITS OWN saved draft via carryThrough (the callee's partial
   *   is dropped: salvage is opt-in per level). Nodes and handler bodies
   *   rebuild the exception instead, so everything above compiled code
   *   (the graph engine, the CLI entry) sees aborts exactly as before.
   *
   * Returns null only at global scope for the interrupt half; the aborted
   * check still applies there (an abort during module init should crash
   * init, not become data in a global). */
  private assignmentInterruptGuard(
    varRef: TsNode,
    opts?: { bindOnAborted?: boolean },
  ): TsNode | null {
    const abortedGuard = this.assignmentAbortedGuard(varRef, {
      bindOnAborted: opts?.bindOnAborted !== false,
    });
    if (this.scopes.current().type === "global") return abortedGuard;
    if (this.insideHandlerBody) {
      return ts.statements([
        ts.if(
          this.interruptCheckRaw(this.str(varRef)),
          ts.throw(`new Error("Cannot throw an interrupt inside a handler body")`),
        ),
        abortedGuard,
      ]);
    }
    // Interrupt check before halt.
    // In function context, halt with the interrupt array directly so
    // the caller's hasInterrupts check can detect it.
    const haltValue =
      this.scopes.current().type === "node"
        ? ts.obj([ts.setSpread(ts.runtime.state), ts.set("data", varRef)])
        : varRef;
    return ts.statements([
      ts.if(
        this.interruptCheck(varRef),
        ts.statements([ts.methodCall(ts.id("runner"), "halt", [haltValue]), ts.return()]),
      ),
      abortedGuard,
    ]);
  }

  /** The aborted-result half of the post-call guard. Function and block
   * scopes halt with their own AbortedResult (carryThrough applies the
   * salvage rule); handler bodies and every other scope rebuild the
   * exception — handlers run outside the runner-step machinery (there is
   * no runner to halt), and nothing above compiled code consumes aborted
   * values.
   *
   * In a finalize-bearing scope, the stop runs the finalize — and when
   * the guarded value is a real local (`bindOnAborted`), the callee's
   * partial is first bound into it via partialValueOrNull(), so the
   * finalize reads it like any other local. Bare-call temps have nothing
   * to bind. */
  private assignmentAbortedGuard(varRef: TsNode, opts?: { bindOnAborted?: boolean }): TsNode {
    const scopeType = this.scopes.current().type;
    const expr = this.str(varRef);
    if (!this.insideHandlerBody && (scopeType === "function" || scopeType === "block")) {
      const frameVar = scopeType === "block" ? "__bstack" : "__stack";
      const scopeName = JSON.stringify(this.scopes.currentName());
      if (this.finalize.isActive()) {
        const bind =
          opts?.bindOnAborted === true
            ? [ts.raw(`${expr} = __abortedCallee.partialValueOrNull()`)]
            : [];
        return ts.if(
          ts.raw(`isAborted(${expr})`),
          ts.statements([
            ts.raw(`const __abortedCallee = ${expr}`),
            ...bind,
            ...this.finalize.stopScope("__abortedCallee"),
          ]),
        );
      }
      return ts.if(
        ts.raw(`isAborted(${expr})`),
        ts.statements([
          ts.raw(`runner.halt(${expr}.carryThrough(__run.log, ${frameVar}, ${scopeName}))`),
          ts.return(),
        ]),
      );
    }
    return ts.if(ts.raw(`isAborted(${expr})`), ts.raw(`throw ${expr}.toError()`));
  }

  /**
   * Assign a value that can be a bubbled Interrupt[] in place of a real one,
   * and check it with the statements `checkValue` builds.
   *
   * The value is normally stored in the target and checked there. A slice is
   * different. `xs[0:2] = ask()` puts the value's items into `xs`, and
   * checking `xs` afterwards would miss the interrupts. So for a slice the
   * value goes into a temporary, the check runs on that, and the list changes
   * only when the value is a real one. A resume runs the statement again, so
   * the list gets the value once.
   */
  private assignAndCheck(
    target: AssignmentTarget,
    value: CompiledValue,
    checkValue: (valueRef: TsNode, isTemporary: boolean) => TsNode[],
  ): TsNode[] {
    const { scope, variableName, accessChain = [], blockDepth = 0 } = target;
    const assign = (assigned: CompiledValue) =>
      this.assigns.scopedAssign(scope!, variableName, assigned, accessChain, blockDepth);
    if (accessChain[accessChain.length - 1]?.kind === "slice") {
      const temp = this.statementTemp("__sliceValue");
      return [
        ...value.get,
        ts.constDecl(temp, value.value),
        ...checkValue(ts.id(temp), true),
        assign(untagged(ts.id(temp))),
      ];
    }
    const varRef = this.assigns.lhs(scope!, variableName, accessChain, blockDepth);
    return [assign(value), ...checkValue(varRef, false)];
  }

  /** `x = f()`, and `x = try f()`: the assignment and the guard that stops
   *  this scope when the call paused or was aborted. */
  private assignCallResult(node: Assignment, value: AgencyNode): TsNode {
    return ts.statements(
      this.assignAndCheck(node, this.compileValue(value), (valueRef, isTemporary) => {
        const guard = this.assignmentInterruptGuard(valueRef, { bindOnAborted: !isTemporary });
        return guard ? [guard] : [];
      }),
    );
  }

  private _processAssignmentInner(node: Assignment): TsNode {
    const { variableName, typeHint, value } = node;

    // A single-expression match/if arm whose value may interrupt is lowered to
    // this temp binding so the call sits at statement position (#430). The node
    // call is now hidden from `processMatchYield`'s guard, so re-apply it here.
    if (node.matchArmValueTemp) {
      this.assertMatchArmValueNotGraphNode(value);
    }

    if (this.isNodeTransition(value)) {
      return this.processNode(value);
    }

    if (value.type === "functionCall" && value.functionName === "llm") {
      return this.processLlmCall(node, typeHint, value);
    } else if (this.isInterruptExpression(value)) {
      const { effect, messageExpr, dataExpr } = this.extractInterruptFields(
        value as InterruptStatement,
      );
      const origin = moduleIdToOrigin(this.moduleId);
      const makeAssign = (val: string) =>
        this.str(
          this.assigns.scopedAssign(
            node.scope!,
            variableName,
            // An answer to an interrupt is a new value, with no tags.
            untagged(ts.raw(val)),
            node.accessChain,
            node.blockDepth ?? 0,
          ),
        );
      const opts = this.checkpointOpts();
      return ts.raw(
        renderInterruptAssignment.default({
          assignResolve: makeAssign("__response.value"),
          assignApprove: makeAssign("true"),
          handlerApprove: makeAssign("__handlerResult.value"),
          ...this.interruptTemplateArgs(effect, messageExpr, dataExpr, origin),
          nodeContext: this.scopes.current().type === "node",
          interruptIdKey: `__interruptId_${this.steps.joined("_")}`,
          ...opts,
        }),
      );
    } else if (value.type === "functionCall") {
      return this.assignCallResult(node, value);
    } else if (this.rhsMayBubbleInterrupts(value)) {
      // `try` catches FAILURES, not interrupts — an Interrupt[] bubbling out
      // of the callee passes through __tryCall (and __catchResult, and `||`)
      // untouched and must halt this scope exactly like a plain
      // function-call assignment. Without this guard the raw interrupt
      // array is assigned to the variable (isSuccess and isFailure both
      // false) and the paused state is stranded. The predicate walks binOp
      // trees so `try f() catch v` and `try f() || x` are covered, not just
      // a bare top-level tryExpression.
      return this.assignCallResult(node, value);
    } else if (value.type === "messageThread") {
      return this.processMessageThread(value, node);
    } else {
      return this.assigns.scopedAssign(
        node.scope!,
        variableName,
        this.compileValue(value),
        node.accessChain,
        node.blockDepth ?? 0,
      );
    }
  }

  /**
   * Process an llm() function call. Generates a direct runPrompt() call
   * (no inner function wrapper). Handles async/sync, interrupt checking,
   * response format from type hints, and tools from config object.
   */
  private processLlmCall(
    // Where the reply goes.
    target: AssignmentTarget,
    variableType: VariableType | undefined,
    node: FunctionCall,
    // What the generated code does when the call paused on an interrupt:
    // halt the scope here, or return the interrupts to the function that
    // wraps the call (see triedCallBody).
    onInterrupt: "halt" | "return" = "halt",
  ): TsNode {
    const _variableType = variableType || {
      type: "primitiveType" as const,
      value: "string",
    };

    const zodSchema = this.zodSchemaFor(_variableType);
    // A plain `string` reply needs no response format. Decide that on the
    // type behind any aliases, so `type Reply = string` and
    // `const reply: Reply = llm(...)` get the raw text, as `string` does,
    // and not the JSON text `{"response": "..."}`.
    const needsResponseFormat =
      this.zodSchemaFor(safeResolveType(_variableType, this.scopes.visibleTypeAliasesFull())) !==
      DEFAULT_SCHEMA;

    // Extract prompt from first argument, using processNode to get scoped variable references
    const promptArg = node.arguments[0];
    const promptNode = promptArg ? this.processCallArg(promptArg) : ts.raw("``");

    // Everything after the prompt becomes the clientConfig, passed straight
    // through to runPrompt. Tools (AgencyFunction instances, MCP tools) live
    // in config.tools and are handled entirely by runPrompt at runtime.
    const argsAfterPrompt = node.arguments.slice(1);
    const hasNamedOptions = argsAfterPrompt.some((a) => a.type === "namedArgument");
    let clientConfig: TsNode;
    if (!hasNamedOptions) {
      // Back-compat: a lone positional options object (or nothing) passes
      // through unchanged, keeping generated output byte-identical.
      const configArg = argsAfterPrompt[0];
      clientConfig = configArg ? this.processCallArg(configArg) : ts.obj({});
    } else {
      // Named option args (`llm(prompt, model: "x", tools: [t])`) fold into a
      // single object; a positional options object, if also present, is
      // spread in first so named args win on conflict.
      const configEntries: TsObjectEntry[] = [];
      for (const arg of argsAfterPrompt) {
        if (arg.type === "namedArgument") {
          const keyCode = arg.name.replace(/"/g, '\\"');
          configEntries.push(ts.set(`"${keyCode}"`, this.processNode(arg.value)));
        } else if (arg.type === "splat") {
          // `processCallArg` already lowers a splat to a spread node; spread
          // the underlying expression once to avoid emitting `......expr`.
          configEntries.push(ts.setSpread(this.processNode(arg.value)));
        } else {
          configEntries.push(ts.setSpread(this.processCallArg(arg)));
        }
      }
      clientConfig = ts.obj(configEntries);
    }

    // Thread expression: the shared active thread.
    const threadExpr: TsNode = ts.threads.getOrCreateActive();

    // Build runPrompt config object. `ctx` and `stateStack` are no longer
    // passed at the call site — `runPrompt` reads them from the active
    // ALS frame via `getRuntimeContext()`.
    const runPromptEntries: Record<string, TsNode> = {
      prompt: promptNode,
      messages: $(threadExpr).done(),
    };
    if (needsResponseFormat) {
      runPromptEntries.responseFormat = $.z()
        .prop("object")
        .namedArgs({ response: ts.raw(zodSchema) })
        .done();
    }
    runPromptEntries.clientConfig = clientConfig;
    // Partials ergonomics (spec Part 2): thread the enclosing def's
    // declared return type so a saveDraft tool in this call's tools
    // array gets an honest value schema. Emitted only when the call has
    // arguments beyond the prompt — a bare llm("...") can never carry
    // tools, and skipping it keeps those call sites byte-identical.
    // An `any` return is skipped at the TYPE level (isAnyType), so the
    // runtime falls back to the string schema.
    if (argsAfterPrompt.length > 0) {
      const declaredReturn = this.scopes.enclosingDeclaredReturnType();
      if (declaredReturn !== undefined && !isAnyType(declaredReturn)) {
        runPromptEntries.draftSchema = ts.raw(this.zodSchemaFor(declaredReturn));
      }
    }
    runPromptEntries.maxToolCallRounds = ts.num(this.agencyConfig.maxToolCallRounds || 10);
    // Both of these live on the ACTIVATION, not `__self`. An llm() call
    // inside a block argument (a decorated body, a retry block) runs with the
    // block frame's `__self`, which is dropped when the block returns. A list
    // of removed tools kept there would come back empty on the next run of
    // the block, so a tool removed for failing destructively would be offered
    // to the model again. The activation is the enclosing function's frame
    // and outlives every block (docs/dev/language/destructive-regions.md).
    runPromptEntries.removedTools = this.removedToolsSlot();
    // Decision 8: hand runPrompt this function's activation so a
    // destructive tool executed inside the call marks OUR `__destructiveRan`,
    // which our exit stamp reads. By-reference, like `removedTools`.
    runPromptEntries.destructiveSink = ts.runtime.activation;
    runPromptEntries.checkpointInfo = ts.raw("runner.getCheckpointInfo()");

    const runPromptCall = $(ts.id("runPrompt"))
      .call([ts.runtime.run, ts.obj(runPromptEntries)])
      .done();

    return ts.statements([
      ts.assign(this.removedToolsSlot(), ts.binOp(this.removedToolsSlot(), "||", ts.arr([]))),
      // A model's reply is a new value, with no tags.
      ...this.assignAndCheck(target, untagged(ts.await(runPromptCall)), (replyRef) =>
        this.llmInterruptCheck(replyRef, onInterrupt),
      ),
    ]);
  }

  /** The check after an `llm()` call: when the reply is a bubbled
   *  Interrupt[], stop here. See `processLlmCall` for `onInterrupt`. */
  private llmInterruptCheck(replyRef: TsNode, onInterrupt: "halt" | "return"): TsNode[] {
    if (this.insideHandlerBody) {
      return [
        ts.if(
          this.interruptCheckRaw(this.str(replyRef)),
          ts.throw(`new Error("Cannot throw an interrupt inside a handler body")`),
        ),
      ];
    }
    if (onInterrupt === "return") {
      return [ts.if(this.interruptCheck(replyRef), ts.return(replyRef))];
    }
    const isNodeContext = this.scopes.current().type === "node";
    const haltValue = isNodeContext
      ? ts.obj({ messages: ts.runtime.threads, data: replyRef })
      : replyRef;
    return [
      ts.comment("halt if this is an interrupt"),
      ts.if(
        this.interruptCheck(replyRef),
        ts.statements([ts.methodCall(ts.id("runner"), "halt", [haltValue]), ts.return()]),
      ),
    ];
  }

  private processDebuggerStatement(node: DebuggerStatement): TsNode {
    if (this.agencyConfig?.instrument === false) {
      // Debug/trace mode off: debugger keyword is a no-op
      return ts.empty();
    }

    // The call runs under the step's own runner, so its path is the
    // step's with the id repeated (`1.1` for the second statement). Record
    // it, or the debugger could not show the line a breakpoint stopped on.
    this._sourceMapBuilder.record([...this.steps.snapshot(), this.steps.currentId()], node.loc);
    return ts.runnerDebugger({
      id: this.steps.currentId(),
      label: node.label || "",
    });
  }

  // TODO(follow-up): `thread {}` should desugar into a call to a stdlib
  // `__internal_thread(opts, block)` function so future named args don't
  // require parser+IR+codegen+runtime edits in five files. See
  // `docs/superpowers/specs/2026-05-30-thread-as-agency-function.md`.
  private processMessageThread(node: MessageThread, assignTo?: Assignment): TsNode {
    const id = this.steps.currentId();
    const method =
      node.threadType === "subthread" ? ("createSubthread" as const) : ("create" as const);

    // Body: process each statement with substep tracking
    const bodyNodes = this.processBodyAsParts(node.body);

    // The Runner's thread() method handles setup (create + pushActive) and
    // cleanup (popActive). If the thread result is assigned, clone messages
    // INSIDE the callback (before popActive runs in the finally block).
    if (assignTo) {
      bodyNodes.push(
        this.assigns.scopedAssign(
          assignTo.scope!,
          assignTo.variableName,
          untagged(ts.methodCall(ts.threads.active(), "cloneMessages")),
          assignTo.accessChain,
          assignTo.blockDepth ?? 0,
        ),
      );
    }

    // Optional named args: thread(label, summarize, continue, session, hidden).
    // Each is an Expression in the AST — process to TsNode so codegen
    // can splice it into the opts arg. Codegen-time mutual exclusion
    // check defends parse-time guard.
    if (node.continueExpr && node.sessionExpr) {
      throw new Error(
        "thread() cannot use both `continue` and `session` — they are mutually exclusive",
      );
    }
    // `subthread` is identity-bound to its parent's context at create
    // time; resuming via `continue` or `session` would either need to
    // re-derive that parent (ambiguous) or strip the subthread linkage
    // (silently lossy). Reject at codegen so users see a clear error
    // instead of confusing runtime behaviour. (Parse-time rejection
    // would be nicer but the shared parser doesn't know which variant
    // we're in.)
    if (node.threadType === "subthread" && (node.continueExpr || node.sessionExpr)) {
      throw new Error(
        "subthread() does not support `continue` or `session` — those modes " +
          "resume a top-level thread. Use `thread(continue: ...)` or " +
          "`thread(session: ...)` instead.",
      );
    }
    const label = node.label ? this.processNode(node.label) : null;
    const summarize = node.summarize ? this.processNode(node.summarize) : null;
    const continueExpr = node.continueExpr ? this.processNode(node.continueExpr) : null;
    const sessionExpr = node.sessionExpr ? this.processNode(node.sessionExpr) : null;
    const hidden = node.hidden ? this.processNode(node.hidden) : null;

    return ts.runnerThread({
      id,
      method,
      body: bodyNodes,
      label,
      summarize,
      continueExpr,
      sessionExpr,
      hidden,
    });
  }

  private processBlockPlain(node: IfElse | WhileLoop | ForLoop | MatchBlock): TsNode {
    const processBody = (body: AgencyNode[]): TsNode =>
      ts.statements(body.map((s) => this.withPlainFlip(s, this.processNode(s))));

    if (node.type === "ifElse") {
      const elseIf = flattenedElseIf(node);
      let elseBody: TsNode | undefined;
      if (elseIf) {
        elseBody = this.processBlockPlain(elseIf);
      } else if (node.elseBody?.length) {
        elseBody = processBody(node.elseBody);
      }
      return ts.if(this.processNode(node.condition), processBody(node.thenBody), { elseBody });
    }
    if (node.type === "whileLoop") {
      return ts.while(this.processNode(node.condition), processBody(node.body));
    }
    if (node.type === "matchBlock") {
      // Match compiles to if/else chain. Cases may also carry comment/newLine
      // entries; keep only real arms (type-narrowing filter, not a cast).
      const expression = this.processNode(node.expression);
      const filteredCases = node.cases.filter(
        (c): c is MatchBlockCase => c.type === "matchBlockCase",
      );
      let result: TsNode | undefined;
      let elseBody: TsNode | undefined;
      for (const caseItem of filteredCases) {
        if (caseItem.caseValue === "_") {
          elseBody = processBody(caseItem.body);
        }
      }
      const nonDefault = filteredCases.filter((c) => c.caseValue !== "_");
      if (nonDefault.length === 0) {
        return elseBody ?? ts.empty();
      }
      const elseIfs = nonDefault.slice(1).map((c) => ({
        condition: ts.binOp(expression, "===", this.processNode(c.caseValue as AgencyNode)),
        body: processBody(c.body),
      }));
      return ts.if(
        ts.binOp(expression, "===", this.processNode(nonDefault[0].caseValue as AgencyNode)),
        processBody(nonDefault[0].body),
        { elseIfs, elseBody },
      );
    }
    return this.processPlainForLoop(node);
  }

  /**
   * Emit a plain-JS for-loop (used inside handler bodies) that iterates arrays
   * by (element, index) and records/plain objects by (key, value) — the same
   * array-vs-record normalization `Runner.loop` applies in stepped mode. The
   * old emission looped `i < iterable.length` over `iterable[i]`, which over a
   * record iterated zero times (`.length` is undefined) and made `for (k in
   * record)` a `for...of` over a non-iterable object (a TypeError). All three
   * for-loop implementations (this, `Runner.loop`, the type checker) now agree.
   *
   *   const __src = <iterable>;
   *   const __isArr = Array.isArray(__src);
   *   const __keys = __isArr ? __src
   *     : (__src != null && typeof __src === "object" ? Object.keys(__src) : []);
   *   for (let __i = 0; __i < __keys.length; __i++) {
   *     const <item>   = __keys[__i];                        // element | key
   *     const <second> = __isArr ? __i : __src[__keys[__i]]; // index   | value
   *     ...body
   *   }
   */
  private processPlainForLoop(node: ForLoop): TsNode {
    const n = this.plainForLoopCounter++;
    const src = `__forsrc_${n}`;
    const isArr = `__forisarr_${n}`;
    const keys = `__forkeys_${n}`;
    const i = `__fori_${n}`;

    const loopBody: TsNode[] = [
      ts.constDecl(node.itemVar as string, ts.index(ts.id(keys), ts.id(i))),
    ];
    if (node.indexVar) {
      loopBody.push(ts.constDecl(node.indexVar, ts.raw(`${isArr} ? ${i} : ${src}[${keys}[${i}]]`)));
    }
    for (const s of node.body) loopBody.push(this.withPlainFlip(s, this.processNode(s)));

    return ts.statements([
      ts.constDecl(src, this.processNode(node.iterable)),
      ts.constDecl(isArr, ts.raw(`Array.isArray(${src})`)),
      ts.constDecl(
        keys,
        ts.raw(
          `${isArr} ? ${src} : (${src} != null && typeof ${src} === "object" ? Object.keys(${src}) : [])`,
        ),
      ),
      ts.forC(
        ts.letDecl(i, ts.num(0)),
        ts.binOp(ts.id(i), "<", ts.prop(ts.id(keys), "length")),
        ts.postfix(ts.id(i), "++"),
        ts.statements(loopBody),
      ),
    ]);
  }

  /**
   * Compile the synthetic `__objectRest(source, ["a", "b", ...])` call emitted
   * by the pattern lowering pass for `let { a, b, ...rest } = obj` into a
   * native-JS IIFE. No runtime helper required.
   *
   *   __objectRest(source, ["a", "b"])
   *   → (({ a: __k0, b: __k1, ...__r }) => __r)(<resolved source>)
   *
   * For `let { ...rest } = obj` (no excluded keys), emits
   *   (({ ...__r }) => __r)(<resolved source>)
   */
  private buildObjectRestIIFE(node: FunctionCall): string {
    const [sourceArg, keysArg] = node.arguments;
    const sourceJs = this.str(this.processNode(sourceArg as Expression));

    const keys: string[] = [];
    if (keysArg && "type" in keysArg && keysArg.type === "agencyArray") {
      for (const item of keysArg.items) {
        if ("type" in item && item.type === "string") {
          const value = item.segments[0];
          if (value?.type === "text" && value.value.length > 0) {
            keys.push(value.value);
          }
        }
      }
    }

    const destructured = keys.map((k, i) => `${k}: __k${i}`).join(", ");
    // Empty destructured (no excluded keys) collapses the leading comma so
    // we never emit invalid `(({ , ...__r }) => ...)`.
    const params = destructured.length > 0 ? `{ ${destructured}, ...__r }` : `{ ...__r }`;
    return `((${params}) => __r)(${sourceJs})`;
  }

  private compileValueInGlobalInit(node: AgencyNode, position: number): CompiledValue {
    this.insideGlobalInit = true;
    try {
      return this.compileValue(node, (name) => `${name}_${position}`);
    } finally {
      this.insideGlobalInit = false;
    }
  }

  private processNodeInGlobalInit(node: AgencyNode): TsNode {
    this.insideGlobalInit = true;
    try {
      return this.processNode(node);
    } finally {
      this.insideGlobalInit = false;
    }
  }

  private buildHandlerArrow(
    handlerName: string,
    handlerScope?: ScopeType,
    handlerBlockDepth?: number,
  ): TsNode {
    if (this.names.isDirectCallFunction(handlerName)) {
      // Built-in handler (approve/reject/propagate): call with no args
      return ts.arrowFn(
        [
          { name: "__run", typeAnnotation: "__Run" },
          { name: "__data", typeAnnotation: "any" },
        ],
        ts.call(ts.id(handlerName), []),
        { async: true },
      );
    }

    // User-defined function handler: use __call. Resolve the callee
    // through scopedVar when scope info is available so locals
    // (`__stack.locals.NAME`), globals, statics, etc. are dereferenced
    // correctly instead of being emitted as bare JS identifiers.
    const handlerBlockFrameVar =
      handlerScope === "block" || handlerScope === "blockArgs"
        ? this.scopes.blockFrameVar(handlerBlockDepth ?? 0)
        : undefined;
    const callee = handlerScope
      ? ts.scopedVar(handlerName, handlerScope, this.moduleId, handlerBlockFrameVar)
      : ts.id(handlerName);
    return this.handlerArrowCalling(callee);
  }

  /** The handler function the runtime calls, `async (__run, __data) =>
   *  __call(__run, callee, [__data])`, for a callee that is a named
   *  function or the block an inline handler function compiles to. */
  private handlerArrowCalling(callee: TsNode): TsNode {
    const descriptor = ts.obj({
      type: ts.str("positional"),
      args: ts.arr([ts.id("__data")]),
    });
    const callExpr = ts.runtimeCall({ callee, descriptor, config: this.buildStateConfig() });
    return ts.arrowFn(
      [
        { name: "__run", typeAnnotation: "__Run" },
        { name: "__data", typeAnnotation: "any" },
      ],
      ts.await(callExpr),
      { async: true },
    );
  }

  private processHandleBlockWithSteps(node: HandleBlock): TsNode {
    const id = this.steps.currentId();
    const subKey = this.steps.joined();
    const handlerName = `__handler_${subKey}`;

    // An inline handler function was lowered to a block argument by
    // desugarHandlerFunctionsInProgram (lib/preprocessors/handlerDesugar.ts).
    // It is compiled like any block and called like a named function
    // handler, so each run of it has its own steps and its own frame.
    let handler: TsNode;
    if (node.handler.kind === "inline") {
      const block = handlerFunctionBlock(node.handler);
      if (block === undefined) {
        // The builder has one caller, typescriptGenerator.ts, which runs
        // preprocess() first; reaching here is a compiler bug.
        throw new Error(
          "Internal error: an inline handler function reached codegen without being lowered; desugarHandlerFunctionsInProgram did not run.",
        );
      }
      handler = this.handlerArrowCalling(this.processBlockAsExpression(block));
    } else {
      handler = this.buildHandlerArrow(
        node.handler.functionName,
        node.handler.scope,
        node.handler.blockDepth,
      );
    }

    // Body: process each statement with substep tracking
    const bodyNodes = this.processBodyAsParts(node.body);

    return ts.runnerHandle({ id, handler, body: bodyNodes });
  }

  private processWithModifier(node: WithModifier): TsNode {
    const id = this.steps.currentId();
    const handler = this.buildHandlerArrow(node.handlerName);
    const bodyNodes = this.processBodyAsParts([node.statement]);
    return ts.runnerHandle({ id, handler, body: bodyNodes });
  }

  /** In debugger mode, insert debuggerStatement nodes before each
   *  step-triggering statement so that debugStep() is called at every
   *  substep boundary, not just top-level steps. */
  private insertDebugSteps(body: AgencyNode[]): AgencyNode[] {
    if (this.agencyConfig?.instrument === false) return body;
    const expanded: AgencyNode[] = [];
    for (const stmt of body) {
      if (
        !TYPES_THAT_DONT_TRIGGER_NEW_PART.includes(stmt.type) &&
        stmt.type !== "debuggerStatement"
      ) {
        // Borrow the loc of the statement about to execute (see spec note on this)
        expanded.push({
          type: "debuggerStatement",
          loc: stmt.loc,
        } as DebuggerStatement);
      }
      expanded.push(stmt);
    }
    return expanded;
  }

  /** `__activation.__removedTools`: the tool loop's list of tools removed from
   *  the conversation, kept on the enclosing function's frame so a block
   *  argument that runs llm() more than once sees the same list each time. */
  private removedToolsSlot(): TsNode {
    return ts.prop(ts.runtime.activation, "__removedTools");
  }

  // ── Body processing ──

  private processBodyAsParts(body: AgencyNode[], startId = 0): TsNode[] {
    const result: TsNode[] = [];

    // Track the current "part" being built (for non-pipe statements)
    let currentPart: TsNode[] | null = null;

    const nextId = () => startId + result.length;

    const flushPart = () => {
      if (currentPart) {
        const id = nextId();
        result.push(ts.runnerStep({ id, body: currentPart }));
        currentPart = null;
      }
    };

    for (const stmt of body) {
      // Pipe chains produce pre-formed runner nodes
      const pipeStages = this.pipes.tryGetChainStages(stmt);
      if (pipeStages) {
        flushPart();
        // A pipe chain is never a tracked assignment, so it gets only a
        // pre-flip, in a step before the chain's own runner nodes.
        const { pre: pipePre } = this.tracking.statementFlips(
          stmt,
          this.scopes.inDestructiveFunction,
        );
        if (pipePre) {
          currentPart = [pipePre];
          this.steps.push(nextId());
          this._sourceMapBuilder.record(this.steps.snapshot(), stmt.loc);
          this.steps.pop();
          flushPart();
        }
        const baseId = nextId();
        const pipeNodes = this.pipes.expand(stmt as Assignment, pipeStages, baseId);
        for (let i = 0; i < pipeNodes.length; i++) {
          this.steps.push(baseId + i);
          result.push(pipeNodes[i]);
          this._sourceMapBuilder.record(this.steps.snapshot(), stmt.loc);
          this.steps.pop();
        }
        continue;
      }

      if (!TYPES_THAT_DONT_TRIGGER_NEW_PART.includes(stmt.type)) {
        flushPart();
      }

      // Destructive-execution tracking: the pre-flip runs before the
      // statement, the post-flip after. See DestructiveTracking.statementFlips.
      const { pre, post } = this.tracking.statementFlips(stmt, this.scopes.inDestructiveFunction);
      const preNeedsOwnStep = pre !== undefined && COMPOUND_STATEMENT_TYPES.includes(stmt.type);
      if (pre) {
        if (!currentPart) currentPart = [];
        currentPart.push(pre);
        if (preNeedsOwnStep) {
          // A compound statement (handle, if, loop, match, thread) is pushed
          // straight onto `result` below, past the open part, so a flip left
          // in that part would run AFTER the statement and a `return` inside
          // it would leave the function with the flag still false (ADI-56
          // review). Close the pre-flip's step before the statement gets
          // its own. A plain statement joins the same part as its pre-flip,
          // which already runs first, so it costs no extra step.
          this.steps.push(nextId());
          this._sourceMapBuilder.record(this.steps.snapshot(), stmt.loc);
          this.steps.pop();
          flushPart();
        }
      }

      const stepIndex = nextId();
      this.steps.push(stepIndex);
      const processed = post
        ? this.tracking.markOnThrow(this.processStatement(stmt))
        : this.processStatement(stmt);
      if (COMPOUND_RUNNER_KINDS.has(processed.kind)) {
        if (pre && !preNeedsOwnStep) {
          // The pre-flip is sitting in the open part, which would flush after
          // this node. COMPOUND_STATEMENT_TYPES has to name every statement
          // type that produces a compound runner node, or the flip runs late.
          throw new Error(
            `Internal error: statement type \`${stmt.type}\` produced a ${processed.kind} but is missing from COMPOUND_STATEMENT_TYPES`,
          );
        }
        result.push(processed);
      } else {
        if (!currentPart) currentPart = [];
        currentPart.push(processed);
      }
      if (post) {
        if (!currentPart) currentPart = [];
        currentPart.push(post);
      }
      this._sourceMapBuilder.record(this.steps.snapshot(), stmt.loc);
      this.steps.pop();
    }

    flushPart();
    return result;
  }

  /** One statement of plain-mode code, with a destructive pre-flip in
   *  front when it owns a destructive call. Every plain statement list
   *  compiles its statements through this, as every stepped one goes
   *  through `processBodyAsParts`. See DestructiveTracking.plainFlip. */
  private withPlainFlip(stmt: AgencyNode, compiled: TsNode): TsNode {
    const pre = this.tracking.plainFlip(stmt, this.scopes.inDestructiveFunction);
    return pre ? ts.statements([pre, compiled]) : compiled;
  }

  // ------- Imports and pre/post processing -------

  private generateBuiltins(): string {
    return generateBuiltinHelpers(this.functionsUsed);
  }

  /** Build the baked `smoltalkDefaults` object: nested per-provider `apiKey`
   *  and `baseUrl` maps (each key/URL falling back to its conventional env
   *  var), plus model/logLevel/statelog and an optional default provider.
   *  `ollama` is intentionally omitted from `apiKey` — it uses OLLAMA_HOST. */
  private buildSmoltalkDefaults(cfg: AgencyConfig): TsNode {
    // Base URLs: litellm/openai-compat take an env fallback (they require an
    // explicit URL); openRouter/deepInfra have baked defaults in smoltalk, so
    // only emit them when overridden in agency.json.
    const baseUrlFields: Record<string, TsNode> = {
      liteLlm: cfg.client?.baseUrl?.liteLlm
        ? ts.str(cfg.client.baseUrl.liteLlm)
        : ts.binOp(ts.env("LITELLM_BASE_URL"), "||", ts.str("")),
      openAiCompat: cfg.client?.baseUrl?.openAiCompat
        ? ts.str(cfg.client.baseUrl.openAiCompat)
        : ts.binOp(ts.env("OPENAI_COMPAT_BASE_URL"), "||", ts.str("")),
    };
    if (cfg.client?.baseUrl?.openRouter) {
      baseUrlFields.openRouter = ts.str(cfg.client.baseUrl.openRouter);
    }
    if (cfg.client?.baseUrl?.deepInfra) {
      baseUrlFields.deepInfra = ts.str(cfg.client.baseUrl.deepInfra);
    }
    if (cfg.client?.baseUrl?.mlx) {
      baseUrlFields.mlx = ts.str(cfg.client.baseUrl.mlx);
    }

    // API keys are nested under `apiKey`, one slot per provider in
    // `PROVIDER_KEY_VARIABLES`, the table the runtime reads the same keys
    // from at call time. A key written in agency.json is baked; the rest
    // fall back to the variable, read through the host when the module
    // loads. `ollama` is not in the table: it uses OLLAMA_HOST, not a key.
    const configuredKeys = (cfg.client?.apiKey ?? {}) as Record<string, string | undefined>;
    const apiKeyFields: Record<string, TsNode> = {};
    for (const slot of Object.keys(PROVIDER_KEY_VARIABLES)) {
      const configured = configuredKeys[slot];
      apiKeyFields[slot] = configured
        ? ts.str(configured)
        : ts.binOp(ts.env(PROVIDER_KEY_VARIABLES[slot]), "||", ts.str(""));
    }
    // The provider: the configured one; else, when the model is the built-in
    // default too, its built-in provider; else unset, so smoltalk's normal
    // model→provider registry lookup applies to the model the user named.
    const route = defaultRoute(cfg.client, { model: DEFAULT_MODEL, provider: DEFAULT_PROVIDER });
    const smoltalkFields: Record<string, TsNode> = {
      apiKey: ts.obj(apiKeyFields),
      baseUrl: ts.obj(baseUrlFields),
      model: ts.str(route.model),
      logLevel: ts.str(cfg.client?.logLevel || "warn"),
    };
    // smoltalk sends LLM-call logs whenever it gets a statelog config with an
    // apiKey, so the config is left out unless a host and a project id are
    // both configured.
    const smoltalkStatelog = cfg.client?.statelog;
    if (smoltalkStatelog?.host && smoltalkStatelog?.projectId) {
      smoltalkFields.statelog = ts.obj({
        host: ts.str(smoltalkStatelog.host),
        projectId: ts.str(smoltalkStatelog.projectId),
        apiKey: ts.binOp(ts.env("STATELOG_SMOLTALK_API_KEY"), "||", ts.str("")),
        traceId: $(ts.id("nanoid")).call().done(),
      });
    }
    if (route.provider) {
      smoltalkFields.provider = ts.str(route.provider);
    }
    // smoltalk-llama-cpp reads the draft model and the chat wrapper from
    // `config.metadata`, and the baked fields reach smoltalk as top-level
    // config, so they are baked inside a `metadata` object of their own.
    const metadata: Record<string, TsNode> = {};
    if (cfg.client?.llamaCpp?.draftModel) {
      metadata.llamaCppDraftModel = ts.str(cfg.client.llamaCpp.draftModel);
    }
    if (cfg.client?.llamaCpp?.chatWrapper) {
      metadata.llamaCppChatWrapper = ts.str(cfg.client.llamaCpp.chatWrapper);
    }
    if (Object.keys(metadata).length > 0) {
      smoltalkFields.metadata = ts.obj(metadata);
    }
    if (cfg.client?.openRouter) {
      smoltalkFields.openRouter = ts.raw(JSON.stringify(cfg.client.openRouter));
    }
    return ts.obj(smoltalkFields);
  }

  private generateImports(): string {
    const cfg = this.agencyConfig;

    const statelogFields: Record<string, TsNode> = {
      host: ts.str(cfg.log?.host || ""),
      apiKey: cfg.log?.apiKey
        ? ts.str(cfg.log.apiKey)
        : ts.binOp(ts.env("STATELOG_API_KEY"), "||", ts.str("")),
      projectId: ts.str(cfg.log?.projectId || ""),
      debugMode: ts.bool(cfg.log?.debugMode || false),
      observability: ts.bool(cfg.observability || false),
    };
    if (cfg.log?.logFile) {
      statelogFields.logFile = ts.str(cfg.log.logFile);
    }
    if (cfg.log?.requestTimeoutMs !== undefined) {
      statelogFields.requestTimeoutMs = ts.raw(String(cfg.log.requestTimeoutMs));
    }
    if (cfg.log?.maxValueChars !== undefined) {
      statelogFields.maxValueChars = ts.raw(String(cfg.log.maxValueChars));
    }
    if (cfg.log?.metadata) {
      const metaFields: Record<string, TsNode> = {};
      if (cfg.log.metadata.tags) {
        metaFields.tags = ts.raw(JSON.stringify(cfg.log.metadata.tags));
      }
      if (cfg.log.metadata.environment) {
        metaFields.environment = ts.str(cfg.log.metadata.environment);
      }
      if (cfg.log.metadata.userId) {
        metaFields.userId = ts.str(cfg.log.metadata.userId);
      }
      if (cfg.log.metadata.agentVersion) {
        metaFields.agentVersion = ts.str(cfg.log.metadata.agentVersion);
      }
      if (cfg.log.metadata.custom) {
        metaFields.custom = ts.raw(JSON.stringify(cfg.log.metadata.custom));
      }
      statelogFields.metadata = ts.obj(metaFields);
    }
    const statelogConfig = ts.obj(statelogFields);

    const smoltalkDefaults = this.buildSmoltalkDefaults(cfg);

    const runtimeCtxArgs: Record<string, TsNode> = {
      statelogConfig,
      smoltalkDefaults,
      dirname: ts.id("__dirname"),
      host: ts.id("__host"),
    };
    if (this.agencyConfig.verbose) {
      runtimeCtxArgs.verbose = ts.raw("true");
    }
    // Always render the top-level logLevel; `configDefaults()` guarantees
    // a value, so this never emits a runtime default-fallback path. The
    // RuntimeContext uses this to construct ad-hoc loggers in subsystems
    // on demand.
    if (this.agencyConfig.logLevel) {
      runtimeCtxArgs.logLevel = ts.str(this.agencyConfig.logLevel);
    }
    if (this.agencyConfig.checkpoints?.maxRestores !== undefined) {
      runtimeCtxArgs.maxRestores = ts.raw(String(this.agencyConfig.checkpoints.maxRestores));
    }
    if (this.agencyConfig.maxCallDepth !== undefined) {
      runtimeCtxArgs.maxCallDepth = ts.raw(String(this.agencyConfig.maxCallDepth));
    }
    if (this.agencyConfig.failurePropagation !== undefined) {
      runtimeCtxArgs.failurePropagation = ts.str(this.agencyConfig.failurePropagation);
    }
    // Bake the config `budget` into the RuntimeContext, resolving maxTime to ms
    // at compile time. installRootBudget reads this when no --max-cost/--max-time
    // flag is set. (Served agents get the budget via runtime-config overrides
    // instead, since statelog compiles the uploaded source without this config.)
    if (this.agencyConfig.budget !== undefined) {
      const b = this.agencyConfig.budget;
      const budgetFields: Record<string, TsNode> = {};
      if (b.maxCost !== undefined) {
        budgetFields.maxCost = ts.raw(String(b.maxCost));
      }
      if (b.maxTime !== undefined) {
        budgetFields.maxTimeMs = ts.raw(String(parseDurationMs(b.maxTime, "budget.maxTime")));
      }
      runtimeCtxArgs.budget = ts.obj(budgetFields);
    }
    if (cfg.client?.maxToolResultChars !== undefined) {
      runtimeCtxArgs.maxToolResultChars = ts.raw(String(cfg.client.maxToolResultChars));
    }
    if (cfg.client?.maxToolSchemaChars !== undefined) {
      runtimeCtxArgs.maxToolSchemaChars = ts.raw(String(cfg.client.maxToolSchemaChars));
    }
    if (cfg.client?.providerModules && cfg.client.providerModules.length > 0) {
      runtimeCtxArgs.providerModules = ts.arr(cfg.client.providerModules.map((p) => ts.str(p)));
    }
    const trustedModules = this.trustedModulesCode();
    if (trustedModules !== null) {
      runtimeCtxArgs.trustedModules = trustedModules;
    }
    // Emitted only when the program has one, so every other program
    // compiles to the same bytes as before and keeps its code fingerprint.
    const { requiredHostFunctions } = this.compilationUnit;
    if (requiredHostFunctions.length > 0) {
      runtimeCtxArgs.requiredHostFunctions = ts.arr(
        requiredHostFunctions.map((entry) =>
          ts.obj({ name: ts.str(entry.name), file: ts.str(entry.file) }),
        ),
      );
    }
    // Emitted only when set, so a program that leaves it out compiles to
    // the same bytes as before and keeps its code fingerprint.
    if (cfg.sandbox?.unansweredChildInterrupts !== undefined) {
      runtimeCtxArgs.unansweredChildInterrupts = ts.str(cfg.sandbox.unansweredChildInterrupts);
    }
    if (cfg.sandbox?.restrictChildModelCalls !== undefined) {
      runtimeCtxArgs.restrictChildModelCalls = ts.bool(cfg.sandbox.restrictChildModelCalls);
    }

    const traceConfigFields: Record<string, TsNode> = {
      program: ts.str(this.moduleId),
    };
    if (this.agencyConfig.traceDir) {
      traceConfigFields.traceDir = ts.str(this.agencyConfig.traceDir);
    }
    if (this.agencyConfig.traceFile) {
      traceConfigFields.traceFile = ts.str(this.agencyConfig.traceFile);
    }
    runtimeCtxArgs.traceConfig = ts.obj(traceConfigFields);

    const runtimeCtxStatements: TsNode[] = [
      ts.constDecl("__globalCtx", ts.new(ts.id("RuntimeContext"), [ts.obj(runtimeCtxArgs)])),
      // Typed so its declaration (it is the default export) names the type
      // through agency-lang/runtime rather than a path into dist/.
      ts.constDecl("graph", $(ts.runtime.globalCtx).prop("graph").done(), "SimpleMachine<unknown>"),
    ];

    const runtimeCtx: TsNode = ts.statements(runtimeCtxStatements);

    return renderImports.default({
      runtimeContextCode: printTs(runtimeCtx),
      sourceFile: this.sourceFileCode(),
    });
  }

  /** The module's source file, as code: the path from the compiled file's
   *  folder to its `.agency` file, joined to `__dirname` when the module
   *  loads. Null when the output file or the source file is unknown. */
  private sourceFileCode(): string {
    const sourceFile = this.compilationUnit.fromFile;
    if (this.outputFile === undefined || sourceFile === undefined) {
      return "null";
    }
    return printTs(this.fromModuleDir(this.outputFile, sourceFile));
  }

  /** Code for the absolute path of `target` when the module loads: the
   *  path from the compiled file's folder to `target`, joined to
   *  `__dirname`. join, not resolve: in a browser __dirname is a URL, and
   *  the portable path module's resolve then reads process.cwd(), which
   *  throws. */
  private fromModuleDir(outputFile: string, target: string): TsNode {
    const fromOutput = path.relative(path.dirname(outputFile), target);
    return $.id("path")
      .prop("join")
      .call([ts.id("__dirname"), ts.str(fromOutput)])
      .done();
  }

  /** The `sandbox.trustedModules` entries as code, or null when there is
   *  nothing to bake. Each path is written from this compiled file, so the
   *  folders a program trusts do not depend on where its process starts,
   *  and the output holds no folder names from the build machine. With no
   *  output file the code loads from somewhere this compile does not know,
   *  so it bakes none and the program trusts no folders. BuildSession
   *  refuses a list with no config folder before the builder runs. */
  private trustedModulesCode(): TsNode | null {
    const entries = this.agencyConfig.sandbox?.trustedModules ?? [];
    const outputFile = this.outputFile;
    const configDir = this.configDir;
    if (entries.length === 0 || outputFile === undefined || configDir === undefined) {
      return null;
    }
    const fromHere = (written: string): TsNode =>
      this.fromModuleDir(outputFile, path.resolve(configDir, written));
    return ts.arr(
      entries.map((entry) =>
        ts.obj({ source: fromHere(entry.source), compiled: fromHere(entry.compiled) }),
      ),
    );
  }

  private preprocess(): TsNode[] {
    const nodes: TsNode[] = [];
    this.compilationUnit.importedNodes.forEach((importNode) => {
      const from = importNode.agencyFile.replace(".agency", ".js");
      const defaultImportName = this.agencyFileToDefaultImportName(importNode.agencyFile);
      nodes.push(
        ts.importDecl({
          importKind: "default",
          defaultName: defaultImportName,
          from,
        }),
      );
      const nodeParamNames = importNode.importedNodes.map((name) => `__${name}NodeParams`);
      nodes.push(ts.importDecl({ importKind: "named", names: nodeParamNames, from }));
      // Re-exported nodes (synthesized by `resolveReExports`): also emit a
      // JS-level re-export of `__<name>NodeParams` from the source so other
      // files can `import node { ... } from "this-file"`. The default graph
      // is already chained through via `graph.merge(...)` in postprocess.
      if (importNode.reExport && nodeParamNames.length > 0) {
        nodes.push(ts.raw(`export { ${nodeParamNames.join(", ")} } from ${JSON.stringify(from)}`));
      }
    });
    return nodes;
  }

  /** The nodes declared `public node`, for `createAgentHandler`. It reads
   *  the list from the compiled file, so a host cannot serve a node that
   *  has no `public` in front. See docs/dev/hosting/agent-connections.md. */
  private publicNodesExport(): TsNode {
    const names = this.compilationUnit.graphNodes
      .filter((node) => node.public)
      .map((node) => ts.str(declaredName(node.nodeName)));
    return ts.export(ts.varDecl("const", "__publicNodes", ts.arr(names)));
  }

  /** The name of the node tools are called in, for a file the compiler
   *  added one to, and nothing for any other file. `createAgentHandler`
   *  reads it to refuse a file compiled before that node existed. */
  private offeredCallNodeExport(): TsNode[] {
    const added = this.compilationUnit.graphNodes.some(
      (node) => node.nodeName === OFFERED_CALL_NODE,
    );
    if (!added) {
      return [];
    }
    return [ts.export(ts.varDecl("const", "__offeredCallNode", ts.str(OFFERED_CALL_NODE)))];
  }

  private postprocess(): TsNode[] {
    const result: TsNode[] = [];

    Object.keys(this.adjacentNodes).forEach((nodeName) => {
      const adjacent = this.adjacentNodes[nodeName];
      if (adjacent.length === 0) {
        return;
      }
      result.push(
        $(ts.id("graph"))
          .prop("conditionalEdge")
          .call([ts.str(nodeName), ts.arr(adjacent.map((a: string) => ts.str(a)))])
          .done(),
      );
    });

    this.compilationUnit.importedNodes.forEach((importNode) => {
      const defaultImportName = this.agencyFileToDefaultImportName(importNode.agencyFile);
      result.push(
        $(ts.id("graph"))
          .prop("merge")
          .call([ts.id(defaultImportName)])
          .done(),
      );
    });

    for (const node of this.compilationUnit.graphNodes) {
      const args = node.parameters;
      const fnParams = nodeWrapperParams(args, (n) => this.processNode(n));
      const dataObj: Record<string, TsNode> = {};
      for (const arg of args) {
        dataObj[arg.name] = ts.id(arg.name);
      }
      result.push(
        ts.functionDecl(
          declaredName(node.nodeName),
          fnParams,
          ts.return(
            $(ts.id("runNode"))
              .call([
                ts.obj({
                  ctx: ts.runtime.globalCtx,
                  nodeName: ts.str(declaredName(node.nodeName)),
                  data: ts.obj(dataObj),
                  messages: ts.id("__invocationMessages"),
                  callbacks: ts.id("__invocationCallbacks"),
                  invocation: invocationFromWrapperOptions(),
                  input: ts.id("__invocationInput"),
                  abortSignal: ts.id("__invocationAbortSignal"),
                  pauseSignal: ts.id("__invocationPauseSignal"),
                  initializeGlobals: ts.id("__initializeGlobals"),
                }),
              ])
              .done(),
          ),
          {
            async: true,
            export: true,
            returnType: "Promise<RunNodeResult<any>>",
          },
        ),
      );
      result.push(
        ts.export(
          ts.varDecl(
            "const",
            `__${declaredName(node.nodeName)}NodeParams`,
            ts.arr(args.map((arg) => ts.str(arg.name))),
          ),
        ),
      );
    }

    result.push(this.publicNodesExport());
    result.push(...this.offeredCallNodeExport());

    if (this.compilationUnit.graphNodes.length > 0) {
      // The direct-run block starts a node by name through runNode, the same
      // call every exported node wrapper makes, so `agency run file.agency:node`
      // can pick any node in this file. runCliEntry starts `main` unless the
      // CLI names another. The names are this file's own: the graph also holds
      // every node merged in from imports, which are not entry points.
      //
      // The node's parameters get no values: a program's command line belongs
      // to the program. `agency run` forwards trailing arguments to the child
      // process, where `std::args` reads them.
      const nodeNames = ts.arr(
        this.compilationUnit.graphNodes.map((node) => ts.str(declaredName(node.nodeName))),
      );
      const startNode = ts.arrowFn(
        [{ name: "nodeName", typeAnnotation: "string" }],
        ts.call(ts.id("runNode"), [
          ts.obj({
            ctx: ts.id("__globalCtx"),
            nodeName: ts.id("nodeName"),
            data: $(ts.id("initialState")).prop("data").done(),
            messages: $(ts.id("initialState")).prop("messages").done(),
            initializeGlobals: ts.id("__initializeGlobals"),
          }),
        ]),
      );
      result.push(
        ts.if(
          $(ts.id("__host"))
            .prop("system")
            .prop("isMainModule")
            .call([$(ts.id("import")).prop("meta").prop("url").done()])
            .done(),
          ts.statements([
            ts.tryCatch(
              ts.statements([
                ts.varDecl(
                  "const",
                  "initialState",
                  ts.obj({
                    messages: ts.newThreadStore(),
                    data: ts.obj({}),
                  }),
                ),
                ts.varDecl(
                  "const",
                  "__result",
                  ts.await(
                    ts.call(ts.id("runCliEntry"), [
                      ts.obj({
                        nodeNames,
                        startNode,
                        resume: ts.id("__resumeFromCheckpoint"),
                      }),
                    ]),
                  ),
                ),
                // Running a node directly from the CLI: interrupts that no
                // handler settled have surfaced to the user. resolveCliInterrupts
                // is that user endpoint — under a run policy it decides each one
                // (prompting with --interactive, rejecting otherwise) and resumes
                // via respondToInterrupts; without a policy it reports the
                // unhandled interrupt and exits non-zero. Skipped when imported
                // from TS (guard above is false), where the caller handles
                // interrupts itself.
                ts.await(
                  ts.call(ts.id("resolveCliInterrupts"), [
                    ts.id("__result"),
                    ts.id("respondToInterrupts"),
                  ]),
                ),
              ]),
              ts.statements([
                // A root budget trip (--max-cost/--max-time) exits 3 with a
                // user-facing overrun message and never returns; every other
                // error falls through to the crash path below. User guard()
                // trips never reach here — _runGuarded converts them to
                // Results at their boundary.
                ts.await(ts.call(ts.id("reportBudgetExceededAndExit"), [ts.id("__error")])),
                ts.consoleError(
                  ts.template([
                    {
                      // Real newline char: template part text is raw runtime
                      // characters; the printer escapes, not the caller.
                      text: "\nAgent crashed: ",
                      expr: $(ts.id("__error")).prop("message").done(),
                    },
                  ]),
                ),
                // The uncaught throw below ends the process at once, which
                // would kill any log requests still on their way. The
                // message is already printed, so it does not wait on them.
                ts.await(ts.call(ts.id("flushPendingStatelogPosts"), [])),
                ts.throw("__error"),
              ]),
              "__error: any",
            ),
          ]),
        ),
      );
    }

    result.push(ts.raw("export default graph"));

    return result;
  }
}
