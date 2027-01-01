import type { SourceLocation } from "../types/base.js";
import type { TypeCheckError } from "./types.js";

/**
 * The single source of truth for every diagnostic the type checker can emit.
 *
 * APPEND-ONLY: a shipped code is never renumbered or reused. A retired
 * diagnostic keeps its entry with `retired: true` so the code stays reserved.
 * Codes are AG#### (append-only). Category ranges live in
 * DIAGNOSTIC_CATEGORIES below — the single source for the docs generator
 * and the `agency explain --list` grouping.
 *
 * Message templates use {param} placeholders. Templates are extracted
 * VERBATIM from the legacy inline strings — rendered output must be
 * byte-identical (the migration safety gate). Conditional phrasing NEVER
 * goes into a param (params are structured data, not sentence fragments):
 * a site that built its message conditionally gets one entry per phrasing.
 * EXCEPTION for closed-set WORDS (not fragments): a param may hold a single
 * word chosen from a fixed set — e.g. {kind} = Function|Node, or
 * {argumentWord} = argument|arguments for pluralization — because these are
 * enum-like values, not free-form phrasing.
 *
 * Deliberate `loc: null` (file-level) diagnostics: NO site hardcodes null.
 * Every push passes the nearest AST node's loc; null occurs only dynamically,
 * when the AST genuinely has none — e.g. a reserved-name diagnostic on an
 * IMPORTED alias (no local declaration node), or a synthetic node. The
 * location-audit suite (diagnosticLocations.test.ts) pins the sites that
 * were loc-less before this registry existed.
 */
export const DIAGNOSTICS = {
  reassignToConst: {
    code: "AG4005",
    severity: "error",
    message: "Cannot reassign to constant '{name}'.",
  },
  regexInStructuredOutput: {
    code: "AG6001",
    severity: "error",
    message:
      "'regex' cannot appear in an llm() structured-output type ({context}); LLMs can't return regex values through JSON.",
  },
  typeNotAssignableInContext: {
    code: "AG2001",
    severity: "error",
    message: "Type '{actual}' is not assignable to type '{expected}' ({context}).",
  },
  conditionNotBoolean: {
    code: "AG2002",
    severity: "error",
    message: "Type '{actual}' is not assignable to type 'boolean' (condition).",
  },
  unknownProperty: {
    code: "AG2003",
    severity: "error",
    message: "Unknown property '{key}' on type '{expected}' ({context}).",
  },
  exportRequiresStaticConst: {
    code: "AG7001",
    severity: "error",
    message:
      "Only 'static const' declarations can be exported. Use 'export static const {name} = ...' instead.",
  },
  missingAnnotationStrictMode: {
    code: "AG2004",
    severity: "error",
    message: "Variable '{name}' has no type annotation (strict mode).",
  },
  typeNotAssignable: {
    code: "AG2005",
    severity: "error",
    message: "Type '{actual}' is not assignable to type '{expected}'.",
  },
  forLoopIterableType: {
    code: "AG2006",
    severity: "error",
    message: "For-loop iterable must be an array or Record, got '{actual}'.",
  },
  handlerParamValidated: {
    code: "AG3001",
    severity: "error",
    message:
      "The '!' validation syntax is not allowed on handler parameters. Validate the data inside the handler body if needed.",
  },
  typeParamDefaultOrder: {
    code: "AG1001",
    severity: "error",
    message:
      "Type parameter '{param}' (no default) must come before parameters that have defaults in '{alias}'.",
  },
  shadowsImportedFunction: {
    code: "AG4001",
    severity: "warning",
    message: "'{name}' shadows an imported function.",
  },
  reservedBuiltinRedefined: {
    code: "AG4002",
    severity: "error",
    message: "'{name}' is a reserved built-in; cannot be redefined.",
  },
  reservedBuiltinTypeRedefined: {
    code: "AG4003",
    severity: "error",
    message: "'{name}' is a reserved built-in type; cannot be redefined.",
  },
  validatedParamsRequireResult: {
    code: "AG2007",
    severity: "error",
    message:
      "{kind} '{name}' has validated parameters but its return type is not a Result type. Validated parameters can short-circuit with a failure, so the return type must be 'Result<...>'.",
  },
  docStringParamInterpolation: {
    code: "AG6002",
    severity: "error",
    message:
      "Cannot interpolate parameter '{param}' in doc string — parameter values are not known when the tool description is sent to the LLM.",
  },
  docStringNotConstant: {
    code: "AG6047",
    severity: "error",
    message:
      "Cannot interpolate '{expr}' in a doc string. A doc string can only interpolate the name of a constant declared in this file: a `const` or `static const` set to a string, number, or boolean. For any other value, build the description when the program runs, with `.describe(...)`.",
  },
  notValueParameterized: {
    code: "AG1002",
    severity: "error",
    message:
      "Type '{alias}' is not a value-parameterized type but was given {count} value {argumentWord} (referenced in '{context}').",
  },
  tooManyValueArgs: {
    code: "AG1003",
    severity: "error",
    message:
      "{alias} expects at most {max} value {argumentWord}, got {count} (referenced in '{context}').",
  },
  valueArgsRequired: {
    code: "AG1004",
    severity: "error",
    message:
      "'{alias}' is a value-parameterized type and requires value arguments — write '{alias}({formals})' (referenced in '{context}').",
  },
  tooFewValueArgs: {
    code: "AG1005",
    severity: "error",
    message: "{alias} requires at least {min} value {argumentWord} (referenced in '{context}').",
  },
  unknownTypeAlias: {
    code: "AG1006",
    severity: "error",
    message: "Type alias '{alias}' is not defined (referenced in '{context}').",
  },
  typeAliasNotImported: {
    code: "AG1034",
    severity: "error",
    message:
      "Type alias '{alias}' is declared in '{module}' but not imported here (referenced in '{context}'). Import it by name, or write the type out.",
  },
  typeAliasIsItsOwnMember: {
    code: "AG1035",
    severity: "error",
    message:
      "Type alias '{alias}' lists itself as a member of its own union. It may refer to itself only inside an object, an array, or another structure.",
  },
  castUnrelatedTypes: {
    code: "AG1014",
    severity: "error",
    message:
      "Cannot cast `{from}` to `{to}` because neither type fits the other. If this is intentional, write `{expr} as unknown as {to}`.",
  },
  castResultNotUnwrapped: {
    code: "AG1018",
    severity: "error",
    message:
      "`{expr}` is a `{from}`. A cast does not unwrap it. Unwrap the Result first, with `match` or `catch`, then cast the value if you still need to.",
  },
  castNoSchema: {
    code: "AG1015",
    severity: "error",
    message:
      "A checked cast validates the value at runtime, and `{type}` has no schema to validate against. Remove the `!` to cast without checking.",
  },
  castRefusedPosition: {
    code: "AG1016",
    severity: "error",
    message:
      "A cast is not allowed in this position. Add parentheses: `({left} {op} {right}) as {type}` or `{left} {op} ({right} as {type})`.",
  },
  castCanPauseInOpaquePosition: {
    code: "AG1017",
    severity: "error",
    message:
      "This checked cast runs validators that can pause the program, and it cannot be resumed safely in this position. Move it to its own line: `const value = {cast}`.",
  },
  castCanPauseInHandlerBody: {
    code: "AG1020",
    severity: "error",
    message:
      "`{cast}` runs validators that can pause the program, and a handler body cannot pause. Do the cast before the `handle` block and use the value here.",
  },
  castCanPauseOutsideBody: {
    code: "AG1019",
    severity: "error",
    message:
      "`{cast}` runs validators that can pause the program, and a module-level initializer or a parameter default cannot pause. Do the cast inside a node or a def.",
  },
  typePatternUnknownType: {
    code: "AG1013",
    severity: "error",
    message: "`{name}` is not a type; {hint}",
  },
  genericRequiresTypeArgs: {
    code: "AG1007",
    severity: "error",
    message: "Generic type '{alias}' requires type arguments (referenced in '{context}').",
  },
  builtinGenericArity: {
    code: "AG1008",
    severity: "error",
    message:
      "{alias} expects {expected} type {argumentWord}, got {count} (referenced in '{context}').",
  },
  unknownGenericType: {
    code: "AG1009",
    severity: "error",
    message: "Unknown generic type '{alias}' (referenced in '{context}').",
  },
  notGenericType: {
    code: "AG1010",
    severity: "error",
    message: "Type '{alias}' is not a generic type (referenced in '{context}').",
  },
  tooManyTypeArgs: {
    code: "AG1011",
    severity: "error",
    message:
      "{alias} expects at most {max} type {argumentWord}, got {count} (referenced in '{context}').",
  },
  tooFewTypeArgs: {
    code: "AG1012",
    severity: "error",
    message: "{alias} requires at least {min} type {argumentWord} (referenced in '{context}').",
  },
  bannedBuiltinInStaticInit: {
    code: "AG7002",
    severity: "error",
    message:
      "{contextLabel} cannot call `{builtin}(...)` — {reason}, but static initializers run once at process startup before any per-run state exists. Move this call into a node or a function called from a node.",
  },
  interruptInStaticInit: {
    code: "AG7003",
    severity: "error",
    message:
      "{contextLabel} cannot `interrupt(...)` — interrupts pause the per-run execution stack, but static initializers run once at process startup before any agent run has begun. Move this into a node body.",
  },
  interruptingCallInStaticInit: {
    code: "AG7008",
    severity: "error",
    message:
      "{contextLabel} calls `{fn}`, which may interrupt [{effects}]. Interrupts pause the per-run execution stack, but static initializers run once at process startup before any agent run has begun. Move this into a node body, or answer it at the site by ending the statement with `with approve`.",
  },
  unionFieldNotOnEveryMember: {
    code: "AG2008",
    severity: "error",
    message:
      "Property '{field}' is not available on every member of '{union}'; narrow the value (e.g. with a guard) before accessing it.",
  },
  resultBranchFieldAccess: {
    code: "AG2009",
    severity: "error",
    message:
      "'.{field}' is only available on a {branch} Result; guard with 'if (isSuccess(r))' / 'if (isFailure(r))', use 'r catch …', or 'match (r) {{ … }}'.",
  },
  failureMessageNotString: {
    code: "AG2013",
    severity: "error",
    message:
      "The first argument to failure() is the message shown to a person or a model, so it must be a string. Got '{actual}'.",
  },
  failureDataNotObject: {
    code: "AG2014",
    severity: "error",
    message:
      "The second argument to failure() is its structured data, so it must be an object. Got '{actual}'.",
  },
  failureNeedsData: {
    code: "AG2015",
    severity: "error",
    message:
      "This function declares '{expected}' as its failure data, so failure() needs a second argument. To allow a failure with no data, declare the return type as 'Result<{success}, {expected} | null>'.",
  },
  resultDataNotObject: {
    code: "AG2016",
    severity: "error",
    message:
      "A Result's second type parameter is its failure data, and failure data must be an object. Got '{actual}' ({context}). A failure's message is always a string and is not named in the type.",
  },
  failureSplatArgument: {
    code: "AG2017",
    severity: "error",
    message:
      "failure() cannot take a splat. Codegen appends the checkpoint and function name to every failure() call by position, and a splat of unknown width would displace them. Pass the message and data directly.",
  },
  dimensionMismatch: {
    code: "AG2010",
    severity: "error",
    message:
      "Cannot {op} values of different dimensions ({leftDim} and {rightDim}): '{left}' and '{right}'.",
  },
  propertyDoesNotExist: {
    code: "AG2011",
    severity: "error",
    message: "Property '{property}' does not exist on type '{type}'.",
  },
  partialRequiresNamedArgs: {
    code: "AG6003",
    severity: "error",
    message: ".partial() requires named arguments, e.g. fn.partial(a: 5).",
  },
  unknownPartialParameter: {
    code: "AG6004",
    severity: "error",
    message: "Unknown parameter '{name}' in .partial() call. '{fn}' has parameters: {params}.",
  },
  partialArgNotAssignable: {
    code: "AG6005",
    severity: "error",
    message:
      "Argument type '{actual}' is not assignable to parameter type '{expected}' in .partial() call to '{fn}'.",
  },
  namedArgsOnBuiltinMethod: {
    code: "AG6006",
    severity: "error",
    message: "Named arguments are not supported on built-in method '.{method}()'.",
  },
  methodArityExact: {
    code: "AG6007",
    severity: "error",
    message: "Method '.{method}()' expects {expected} argument(s), got {count}.",
  },
  methodArityAtLeast: {
    code: "AG6008",
    severity: "error",
    message: "Method '.{method}()' expects at least {min} argument(s), got {count}.",
  },
  methodArityRange: {
    code: "AG6009",
    severity: "error",
    message: "Method '.{method}()' expects {min}–{max} argument(s), got {count}.",
  },
  builtinMethodArgNotAssignable: {
    code: "AG6010",
    severity: "error",
    message:
      "Argument type '{actual}' is not assignable to parameter type '{expected}' in call to '.{method}()'.",
  },
  namedArgsOnlyAgencyFunctions: {
    code: "AG6011",
    severity: "error",
    message: "Named arguments can only be used with Agency-defined functions, not '{fn}'.",
  },
  namedArgNotAccepted: {
    code: "AG6012",
    severity: "error",
    message: "'{fn}' does not accept the named argument '{name}'. Allowed: {allowed}.",
  },
  duplicateNamedArg: {
    code: "AG6013",
    severity: "error",
    message: "Duplicate named argument '{name}' in call to '{fn}'.",
  },
  namedArgTypeMismatch: {
    code: "AG6014",
    severity: "error",
    message: "Named argument '{name}' on '{fn}' expects type '{expected}', got '{actual}'.",
  },
  blockArgNotAccepted: {
    code: "AG6015",
    severity: "error",
    message: "'{fn}' does not accept a block argument.",
  },
  callArityExact: {
    code: "AG6016",
    severity: "error",
    message: "Expected {expected} argument(s) for '{fn}', but got {count}.",
  },
  callArityAtLeast: {
    code: "AG6017",
    severity: "error",
    message: "Expected at least {min} argument(s) for '{fn}', but got {count}.",
  },
  callArityRange: {
    code: "AG6018",
    severity: "error",
    message: "Expected {min}-{max} argument(s) for '{fn}', but got {count}.",
  },
  argNotAssignable: {
    code: "AG6019",
    severity: "error",
    message:
      "Argument type '{actual}' is not assignable to parameter type '{expected}' in call to '{fn}'.",
  },
  splatMustBeArray: {
    code: "AG6020",
    severity: "error",
    message: "Splat argument must be an array, got '{actual}' in call to '{fn}'.",
  },
  splatElementNotAssignable: {
    code: "AG6021",
    severity: "error",
    message:
      "Splat element type '{actual}' is not assignable to parameter type '{expected}' in call to '{fn}'.",
  },
  pipeSlotNotAssignable: {
    code: "AG6022",
    severity: "error",
    message: "Type '{actual}' is not assignable to pipe slot of type '{expected}'.",
  },
  splatAfterNamedArg: {
    code: "AG6023",
    severity: "error",
    message: "Splat argument cannot follow a named argument in call to '{fn}'.",
  },
  positionalAfterNamedArg: {
    code: "AG6024",
    severity: "error",
    message: "Positional argument cannot follow a named argument in call to '{fn}'.",
  },
  unknownNamedArg: {
    code: "AG6025",
    severity: "error",
    message: "Unknown named argument '{name}' in call to '{fn}'. {valid}",
  },
  namedArgConflictsPositional: {
    code: "AG6026",
    severity: "error",
    message:
      "Named argument '{name}' conflicts with positional argument at position {position} in call to '{fn}'.",
  },
  positionalFeedsNamedVariadic: {
    code: "AG6027",
    severity: "error",
    message:
      "Positional argument cannot feed variadic parameter '{param}' when it is also bound by name in call to '{fn}'.",
  },
  effectDeclaredTwice: {
    code: "AG3002",
    severity: "error",
    message: "Effect '{effect}' is declared more than once in the same file.",
  },
  effectPayloadConflict: {
    code: "AG3003",
    severity: "error",
    message:
      "Conflicting payload types for effect '{effect}'. All declarations of an effect must agree on its payload.",
  },
  namedArgsOnRaise: {
    code: "AG3004",
    severity: "error",
    message: "Named arguments are not allowed on 'raise'/'interrupt'. Pass the data positionally.",
  },
  alwaysUnknownField: {
    code: "AG3019",
    severity: "error",
    message: "@{tag} names '{field}', which effect '{effect}' does not carry.",
  },
  alwaysBadArgument: {
    code: "AG3020",
    severity: "error",
    message: "@{tag} arguments must be bare field names, each named once (effect '{effect}').",
  },
  alwaysRepeatedTag: {
    code: "AG3021",
    severity: "error",
    message: "@{tag} appears more than once on effect '{effect}'.",
  },
  alwaysScopeConflict: {
    code: "AG3022",
    severity: "error",
    message:
      "Conflicting @always scopes for effect '{effect}'. All tagged declarations of an effect must agree.",
  },
  alwaysStrayTag: {
    code: "AG3023",
    severity: "error",
    message: "@{tag} is only valid on an effect declaration.",
  },
  alwaysPrefixNotList: {
    code: "AG3031",
    severity: "error",
    message:
      "`@alwaysPrefix({field})` on effect `{effect}` needs a list field, and `{field}` is not one.",
  },
  capabilityUnknown: {
    code: "AG3024",
    severity: "error",
    message:
      "Unknown capability '{name}' on '{callable}'. Did you mean '{suggestion}'? The capabilities are {known}.",
  },
  capabilitiesBadArgument: {
    code: "AG3025",
    severity: "error",
    message: "@capabilities arguments must be bare capability names (on '{callable}').",
  },
  capabilitiesRepeatedTag: {
    code: "AG3026",
    severity: "error",
    message: "@capabilities appears more than once on '{callable}'.",
  },
  capabilitiesConflict: {
    code: "AG3027",
    severity: "error",
    retired: true,
    message:
      "RETIRED: the @capabilities tag moved from effect declarations to functions, where one declaration has one tag, so two declarations of an effect can no longer disagree.",
  },
  capabilitiesStrayTag: {
    code: "AG3028",
    severity: "error",
    message: "@capabilities goes on a def or a node.{hint}",
  },
  platformLacksCapability: {
    code: "AG3029",
    severity: "error",
    message:
      "{kind} '{name}' needs the {capability} capability, which the {platform} platform does not have.\n{path}",
  },
  effectDataMissing: {
    code: "AG3005",
    severity: "error",
    message: "Effect '{effect}' expects data {payload}, but none was supplied.",
  },
  effectDataFieldMissing: {
    code: "AG3006",
    severity: "error",
    message: "Effect '{effect}' data field '{field}' is missing.",
  },
  effectDataFieldWrongType: {
    code: "AG3007",
    severity: "error",
    message: "Effect '{effect}' data field '{field}' has the wrong type.",
  },
  effectDataMismatch: {
    code: "AG3008",
    severity: "error",
    message: "Effect '{effect}' data does not match the declared {payload}.",
  },
  unhandledInterrupts: {
    code: "AG3009",
    severity: "warning",
    message: "Function '{fn}' may throw interrupts [{effects}] but is not inside a handler.",
  },
  handlerBodyRaises: {
    code: "AG3010",
    severity: "error",
    retired: true,
    message:
      "RETIRED: handler functions may raise interrupts. The dispatcher skips the executing handler for its own raises, so the recursion this diagnostic guarded against cannot happen. Remove any `// @tc-ignore AG3010` suppressions.",
  },
  interruptInCallback: {
    code: "AG3011",
    severity: "error",
    message:
      "`interrupt` is not allowed inside a callback body (callback registered on '{hook}' may raise [{effects}]). Callbacks fire as side effects; their body cannot pause execution to ask the user a question. Move the `interrupt` into the calling node/function instead, or use a runtime guard if you wanted budget enforcement.",
  },
  raisesNotAnEffectSet: {
    code: "AG3012",
    severity: "error",
    message:
      "'raises {ref}' is not an effect set. Declare '{ref}' with 'effectSet' (not 'type'), or use an inline set like '<...>'.",
  },
  raisesExceeded: {
    code: "AG3013",
    severity: "error",
    message:
      "{kind} '{name}' raises effect '{effect}', which exceeds its declared 'raises {declared}'. Add '{effect}' to the clause.",
  },
  valueMayRaiseAnyEffect: {
    code: "AG3014",
    severity: "error",
    message:
      "{who} may raise any effect (its type has no 'raises' clause), which exceeds the 'raises <{allowed}>' allowed by type '{type}'. Add a 'raises' clause to the value's type.",
  },
  valueEffectExceedsRaises: {
    code: "AG3015",
    severity: "error",
    message:
      "{who} raises effect '{effect}', which exceeds the 'raises <{allowed}>' allowed by type '{type}'. Add '{effect}' to the clause, or use a target type that allows it.",
  },
  finalizeInterrupts: {
    code: "AG3016",
    severity: "error",
    message:
      "'{callee}' can interrupt, and a finalize block cannot contain interrupts. A finalize runs while its scope shuts down, so there is nothing to resume.",
  },
  topLevelStatementNotAllowed: {
    code: "AG3017",
    severity: "error",
    message:
      "Cannot use {kind} at the top level of a file. Top-level code runs at initialization, which cannot branch, loop, or wait — move it inside a node or a function.",
  },
  topLevelHandlerNotAllowed: {
    code: "AG3018",
    severity: "error",
    message:
      "A handler cannot be registered at the top level of a file. Handlers must be inside a node or a function, where there is execution for them to guard.",
  },
  undefinedFunction: {
    code: "AG4004",
    severity: "error",
    message: "Function '{name}' is not defined.",
  },
  importNameNotFound: {
    code: "AG4008",
    severity: "error",
    message: "'{name}' is not defined in '{module}'.",
  },
  importModuleNotFound: {
    code: "AG4009",
    severity: "error",
    message: "Cannot find module '{module}'.",
  },
  importNameNotExported: {
    code: "AG4010",
    severity: "error",
    message:
      "'{name}' is defined in '{module}' but is not exported. Add the 'export' keyword to its definition.",
  },
  sandboxImportRefused: {
    code: "AG4013",
    severity: "error",
    message: "{violation}",
  },
  reservedBlockKeyword: {
    code: "AG4006",
    severity: "error",
    message:
      "`{keyword}` is a reserved block keyword. Write `{keyword} {{ ... }}` or `{keyword}(args) {{ ... }}` directly — the `as` keyword is not supported on {keyword} blocks (there's nothing to bind).",
  },
  sandboxForbiddenProperty: {
    code: "AG4011",
    severity: "error",
    message:
      "'{name}' is not accessible under --agency-only. It reaches JavaScript's Function or prototype chain, which pure Agency code may not use.",
  },
  codeFromString: {
    code: "AG4014",
    severity: "error",
    message:
      "'{name}' is a way to build code from a string at run time, which Agency does not allow. To write code with code, use a splice or a template.",
  },
  parameterRedeclared: {
    code: "AG4012",
    severity: "error",
    message:
      "Cannot redeclare parameter '{name}' with '{declKind}'. Reads after the redeclare would still see the parameter. Assign to it instead, or pick a different name.",
  },
  loopVariableReassigned: {
    code: "AG4016",
    severity: "error",
    message:
      "Cannot assign to '{name}' inside the `for` loop that has '{name}' as its variable. Use a new variable for the changed value.",
  },
  loopVariableRedeclared: {
    code: "AG4015",
    severity: "error",
    message:
      "Cannot declare '{name}' inside the `for` loop that has '{name}' as its variable. Reads after the declaration would still get the loop's item. Pick a different name.",
  },
  undefinedVariable: {
    code: "AG4007",
    severity: "error",
    message: "Variable '{name}' is not defined.",
  },
  matchNotExhaustive: {
    code: "AG5002",
    severity: "error",
    message: "match is not exhaustive: missing {missing}.",
  },
  bareArmBinderShadowsType: {
    code: "AG5003",
    severity: "warning",
    message:
      "`{name}` here binds the value; it does not test the type. Did you mean `p: {name}` or `is {name}`?",
  },
  notAllPathsReturn: {
    code: "AG2012",
    severity: "error",
    message: "Not all code paths return a value in '{fn}'.",
  },
  toolRequiredParamUnbound: {
    code: "AG6028",
    severity: "error",
    message:
      "Tool '{tool}' has a required function-typed parameter '{param}' that is unbound. Bind it with .partial({param}: <value>) before passing it as a tool.",
  },
  toolRequiredParamUnboundTyped: {
    code: "AG6029",
    severity: "error",
    message:
      "Tool '{tool}' has a required function-typed parameter '{param}' that is unbound (its type is {type}). Bind it with .partial({param}: <value>) before passing it as a tool.",
  },
  toolOptionalParamsDropped: {
    code: "AG6030",
    severity: "warning",
    message:
      "Tool '{tool}' will be exposed to the LLM without optional function-typed parameter(s): {params}. The function body must be prepared to run with the declared default for each.",
  },
  saveDraftAtTopLevel: {
    code: "AG6031",
    severity: "error",
    message:
      "saveDraft() cannot be called at module top level — there is no enclosing function, node, or block scope to save a draft for.",
  },
  finalizeDuplicate: {
    code: "AG6032",
    severity: "error",
    message: "A scope can declare at most one finalize block. Combine the logic into one block.",
  },
  finalizeNotTopLevel: {
    code: "AG6033",
    severity: "error",
    message:
      "A finalize block cannot go inside {construct}. Declare it at the top level of the function or block body. A finalize is always active, so nesting it in control flow has no meaning.",
  },
  finalizeSaveDraft: {
    code: "AG6034",
    severity: "error",
    message:
      "saveDraft() has no effect inside a finalize block. The value the finalize returns is already the partial result. Return the value instead.",
  },
  finalizeInNode: {
    code: "AG6035",
    severity: "error",
    message:
      "A finalize block cannot go in a node body. Nothing above a node consumes a partial result yet. Put the finalize in a function or a guard block instead.",
  },
  finalizeReturnShape: {
    code: "AG6036",
    severity: "error",
    message:
      "This scope has a finalize block, so a return expression cannot bury a call inside a bigger expression. If the call were stopped, the expression would consume its partial result before the finalize could run. Assign the call to a local first, then return the local.",
  },
  finalizeBinderCollision: {
    code: "AG6037",
    severity: "error",
    message:
      "finalize binder '{name}' collides with a variable that already exists in this scope. Pick a fresh name. The finalize body reads the scope's locals directly, so a colliding binder would silently shadow the local.",
  },
  finalizeBinderArity: {
    code: "AG6038",
    severity: "error",
    message:
      "finalize yields a single value — the scope's saved draft. Use one binder: finalize as {name} {{ ... }}.",
  },
  requiredParamAfterDefault: {
    code: "AG6039",
    severity: "error",
    message:
      "Parameter '{name}' on '{fn}' has no default but comes after a defaulted parameter. Put defaulted parameters last, so an omitted argument is always a trailing one.",
  },
  toolIsNotAFunction: {
    code: "AG6040",
    severity: "error",
    message:
      "'{expr}' is passed as a tool, but it is a value of type '{actual}', not a function.{shadowHint}",
  },
  staticReassignedAtTopLevel: {
    code: "AG7004",
    severity: "error",
    message:
      "Cannot reassign static `{name}` at module top level — statics are immutable after initialization. Use a global (`const`/`let` without `static`) if you need a mutable value.",
  },
  staticMutatedViaMethod: {
    code: "AG7005",
    severity: "error",
    message:
      "Cannot mutate static `{name}` via `.{method}(...)` at module top level — statics are deep-frozen after initialization. Use a global (`const`/`let` without `static`) if you need a mutable value.",
  },
  conflictingMarkers: {
    code: "AG7006",
    severity: "error",
    message:
      "Function '{name}' cannot be both destructive and idempotent — those markers are contradictory. Pick one.",
  },
  publicNodeName: {
    code: "AG7009",
    severity: "error",
    message: "Only nodes named `tools` and `chat` can be public.",
  },
  publicNodeParams: {
    code: "AG7010",
    severity: "error",
    message: "A public `{name}` node takes {expected}.",
  },
  valueArgNotStatic: {
    code: "AG7007",
    severity: "error",
    message:
      "Type '{alias}' takes value argument '{name}', which is {what}. A value argument must be a literal, a 'static const', an imported name, or a value parameter of the enclosing type alias.",
  },
  unfilledHoles: {
    code: "AG8001",
    severity: "error",
    message:
      "This file is a template with unfilled holes ({names}) and cannot be run directly. Load it with `loadTemplate` and fill it first.",
  },
  holeNeedsTypeAnnotation: {
    code: "AG8002",
    severity: "error",
    message:
      "The hole `#{name}` is in a position that gives it no expected type. Annotate it, for example `#{name}: string`.",
  },
  spliceGeneratorNotImported: {
    code: "AG8005",
    severity: "error",
    message:
      "`{name}` must be imported from another file to be used in a splice. A generator cannot be defined in the file that splices it, because it has to be compiled first.",
  },
  spliceGeneratorRaises: {
    code: "AG8003",
    severity: "error",
    message:
      "Generator '{name}' may raise {effects}, so it cannot run at compile time. Compilation installs no interrupt handlers, so those operations could not complete anyway. Move the effectful work out of the generator.",
  },
  spliceGeneratorUnreadable: {
    code: "AG8004",
    severity: "error",
    message:
      "Generator '{name}' cannot be checked for effects: {reason}. An empty effect list from an incomplete reading means nothing, so it is refused rather than run.",
  },
  spliceGeneratorReachesNonAgency: {
    code: "AG8006",
    severity: "error",
    message:
      "The generator `{name}` reaches non-Agency code through `{importPath}`. Running a generator loads its file and every file that one imports, and loading a JavaScript module runs it, even when the generator calls nothing from it. JavaScript raises no interrupts and cannot be checked. Move `{name}` into a file that imports only `std::` modules and relative `.agency` files, and check what those files import in turn: one of them importing a JavaScript package is the same problem one step down. If the generator itself needs the JavaScript, set `allowNonAgencyGenerators` in your config, which switches this check off for every generator.",
  },
  templateNameNotDefined: {
    code: "AG8015",
    severity: "error",
    message:
      "`{name}` is not defined in this template. A template can only use names it declares or imports itself, because a hole hides whatever fills it. Move the code that defines `{name}` into this template, or move the code that uses it into the fragment that defines it.",
  },
  spliceTopLevelStatement: {
    code: "AG8014",
    severity: "error",
    message:
      "The generator `{name}` returned {kind}, which cannot sit at the top level of a file. Top-level code runs at initialization, which cannot branch, loop, or wait.",
  },
  spliceFragmentKindMismatch: {
    code: "AG8007",
    severity: "error",
    message:
      "The generator `{name}` returned a `{actual}` fragment, but this splice is in {position} position and needs a `{expected}` fragment.",
  },
  spliceGeneratorFailed: {
    code: "AG8008",
    severity: "error",
    message: "The generator `{name}` failed while running: {reason}",
  },
  spliceNested: {
    code: "AG8009",
    severity: "error",
    message:
      "A generator module cannot itself contain a splice. Move the inner generation into a separate module.",
  },
  spliceReferencesOuterName: {
    code: "AG8010",
    severity: "error",
    message:
      "Generated code refers to `{name}`, which it neither declares nor imports. Generated code may use only names it declares itself and names it imports.",
  },
  spliceUsesReservedName: {
    code: "AG8017",
    severity: "error",
    message:
      "Generated code from `{generator}` uses the name `{name}`. Names starting with two underscores are reserved for the compiler.",
  },
  spliceGeneratedExport: {
    code: "AG8013",
    severity: "error",
    message:
      "The generator `{name}` produced an exported declaration (`{declared}`). Generated declarations cannot be exported yet, because other files resolve imports without running generators. Remove the `export`.",
  },
  spliceRedeclaresHostName: {
    code: "AG8012",
    severity: "error",
    message:
      "The generator `{name}` declares `{declared}`, which this file already declares. Generated declarations may not replace existing ones.",
  },
  spliceArgumentNotAvailable: {
    code: "AG8011",
    severity: "error",
    message:
      "The splice argument `{name}` is declared in this file, so it does not exist yet when the generator runs. Splice arguments may be literals, code literals, or imported names.",
  },
  spliceRefused: {
    code: "AG8016",
    severity: "error",
    message:
      "`{file}` contains a splice, and its generator `{name}` was not run, so the file was not fully checked.",
  },
  // Decorator forms of the call and return mismatches. A decorator tag lowers
  // to a call, so these sites are the ordinary ones (see mismatch.ts); the
  // messages name the decorator and the def instead of the synthesized call.
  decoratorShape: {
    code: "AG6043",
    severity: "error",
    message: "'{name}' is declared as a decorator, but {problem}",
  },
  notADecorator: {
    code: "AG6044",
    severity: "error",
    message:
      "'{name}' is not a decorator, so '@{name}' cannot go on '{target}'. Declare it as `decorator def {name}(...)`.",
  },
  decoratorMissingKeyword: {
    code: "AG6045",
    severity: "error",
    message:
      "'{name}' has a decorator's parameters but is not declared as one: a parameter with a default comes before its last two, which only the call record and the block may follow. Declare it as `decorator def {name}(...)`, or put the defaulted parameter last.",
  },
  decoratorArgType: {
    code: "AG6041",
    severity: "error",
    message: "Decorator '{name}' on '{target}' expects '{param}: {expected}', got '{actual}'.",
  },
  decoratorBodyReturn: {
    code: "AG2018",
    severity: "error",
    message:
      "The body of '{target}' returns '{actual}', but decorator '{name}' takes a block returning '{expected}'.",
  },
  decoratorStackedReturn: {
    code: "AG2019",
    severity: "error",
    message:
      "Decorator '{inner}' returns '{actual}', but decorator '{name}' above it on '{target}' takes a block returning '{expected}'.",
  },
  decoratorReturnMismatch: {
    code: "AG2020",
    severity: "error",
    message:
      "'{target}' is declared to return '{declared}', but decorator '{name}' returns '{actual}'.",
  },
  decoratorDraftType: {
    code: "AG2021",
    severity: "error",
    message:
      "The body of '{target}' saves a draft of type '{actual}', but decorator '{name}' takes a block returning '{expected}'.",
  },
  unwrapReturnTypeNotResult: {
    code: "AG2024",
    severity: "error",
    message:
      "`{expr}?` returns a failure from `{name}` when the Result fails, but `{name}` is declared to return `{type}`. Declare it as `Result<{type}>`, or unwrap with `match` or `catch` instead.",
  },
  unwrapInOpaquePosition: {
    code: "AG1021",
    severity: "error",
    message:
      "`{expr}?` cannot be lowered in this position. Move it to its own line: `const value = {expr}?`.",
  },
  unwrapOutsideBody: {
    code: "AG1022",
    severity: "error",
    message:
      "`{expr}?` returns from a function, and a module-level initializer or a parameter default is not inside one. Use it inside a node or a def.",
  },
  unwrapInHandlerBody: {
    code: "AG1023",
    severity: "error",
    message:
      "`{expr}?` cannot be used inside a handler body. Unwrap the Result before the `handle` block, or match on it here.",
  },
  unwrapInParallelArm: {
    code: "AG1024",
    severity: "error",
    message:
      "`{expr}?` would return from a `parallel` arm, and an arm cannot return early. Do the unwrap inside a def the arm calls.",
  },
  unwrapInAssignmentTarget: {
    code: "AG1025",
    severity: "error",
    message:
      "`{expr}?` cannot be a write target. Unwrap into a variable first, then assign to its field.",
  },
  asyncInExpression: {
    code: "AG1026",
    severity: "error",
    message:
      "`async {expr}` must start a statement: write `async {expr}` on its own line, or `let x = async {expr}`. It cannot be part of a larger expression.",
  },
  asyncOutsideBody: {
    code: "AG1027",
    severity: "error",
    message:
      "`async {expr}` runs beside the rest of a function or node body, and a module-level initializer or a parameter default is not inside one. Use it inside a node or a def.",
  },
  asyncInHandlerBody: {
    code: "AG1028",
    severity: "error",
    message:
      "`async {expr}` cannot be used inside a handler body. Call it before the `handle` block, or in a def the handler calls.",
  },
  asyncInCallback: {
    code: "AG1029",
    severity: "error",
    message:
      "`async {expr}` cannot be used inside a callback body. Callbacks run as side effects of a hook and cannot wait for a branch. Call it from the node or def instead.",
  },
  asyncAsParallelArm: {
    code: "AG1030",
    severity: "error",
    message:
      "`async {expr}` cannot be an arm of a `parallel` block, because the arms already run beside each other. Remove the `async`.",
  },
  asyncUnwrap: {
    code: "AG1031",
    severity: "error",
    message:
      "`async {expr}?` cannot unwrap the call. Unwrap the value after it is ready: `let r = async {expr}`, then `const x = r?`.",
  },
  asyncNonCall: {
    code: "AG1032",
    severity: "error",
    message: "`async` must be followed by a call, and `{expr}` is not a call.",
  },
  asyncBranchExit: {
    code: "AG1033",
    severity: "error",
    message:
      "`{keyword}` runs beside `async {expr}`, in a separate branch, and cannot leave the enclosing block from there. Start the `async` call after the `{keyword}`, or use its value before it.",
  },
  gotoInBlock: {
    code: "AG1036",
    severity: "error",
    message:
      "`goto {target}` is inside a block. A block runs as its own function, so it cannot move its node to another node. Return a value from the block, and put the `goto` after the block.",
  },
  unwrapNonResult: {
    code: "AG2023",
    severity: "error",
    message:
      "`{expr}?` needs a `Result`, and `{expr}` is a `{type}`. Only a `Result` can be unwrapped with `?`.",
  },
  parameterAliasCollision: {
    code: "AG2022",
    severity: "error",
    message:
      "Parameter '{param}' of '{fn}' has alias '{alias}', which is already the name or an alias of parameter '{other}'.",
  },
  namedArgumentIsAlias: {
    code: "AG6042",
    severity: "error",
    message:
      "'{name}' is an alias of parameter '{param}' of '{fn}'. In Agency code, use '{param}'.",
  },
  raisesExceededViaDecorator: {
    code: "AG3030",
    severity: "error",
    message:
      "{kind} '{name}' raises effect '{effect}', which exceeds its declared 'raises {declared}'. It is raised by decorator '{decorator}'. Add '{effect}' to the clause.",
  },
  returnInThreadValue: {
    code: "AG6046",
    severity: "warning",
    message:
      "This `return` leaves the enclosing function. It does not set '{variable}', which holds the thread block's list of messages. To keep a value from the block, assign it to a variable declared before the block.",
  },
  expectedReturnMixesResult: {
    code: "AG2025",
    severity: "error",
    message:
      "The expected function '{name}' returns a union with a `Result` in it, so Agency cannot tell whether to wrap what the host returns in a success. Put the union inside the `Result`.",
  },
  tryLlmReturnsText: {
    code: "AG2026",
    severity: "error",
    message:
      "`try llm(...)` always returns text, so it does not fit '{expected}'. Put the `llm()` call in a function that returns '{success}', and use `try` on that function.",
  },
  secretNotACall: {
    code: "AG2027",
    severity: "error",
    message:
      "The secret '{name}' must be the result of a call to a function, as in `secret {name} = env(\"API_KEY\")`.",
  },
  secretPassedToSecret: {
    code: "AG2028",
    severity: "error",
    message:
      "The secret '{name}' passes the secret '{passed}' to its function. A secret's arguments are saved in every checkpoint as plain text, so a secret cannot be one of them. Read '{passed}' inside the function instead.",
  },
} as const;

export type DiagnosticName = keyof typeof DIAGNOSTICS;

/**
 * Category ranges as data (they were prose in the DIAGNOSTICS header comment).
 * The CLI `explain --list` grouping and the docs generator both key off this
 * single source. Append-only, like the codes: a new AG8xxx range means a new
 * entry here. `slug` is the docs filename; `title` is the human heading.
 */
export const DIAGNOSTIC_CATEGORIES = [
  { prefix: "AG1", slug: "types-aliases", title: "Types and aliases" },
  { prefix: "AG2", slug: "checking", title: "Assignability and checking" },
  { prefix: "AG3", slug: "effects", title: "Interrupts, effects, and handlers" },
  { prefix: "AG4", slug: "names", title: "Names, scope, and reserved words" },
  { prefix: "AG5", slug: "match", title: "Match and narrowing" },
  { prefix: "AG6", slug: "tools", title: "Calls, tools, and LLM usage" },
  { prefix: "AG7", slug: "static-init", title: "Static init, config, and imports" },
  { prefix: "AG8", slug: "templates", title: "Code templates and holes" },
] as const;

/** The category a code belongs to, by its AG# prefix, or undefined if none. */
export function categoryForCode(code: string): (typeof DIAGNOSTIC_CATEGORIES)[number] | undefined {
  const prefix = code.slice(0, 3);
  return DIAGNOSTIC_CATEGORIES.find((c) => c.prefix === prefix);
}

/**
 * The {placeholder} names of a template, as a string-literal union.
 * A candidate containing a brace or space is not a placeholder — it comes
 * from an {{escaped}} literal-brace region — and is dropped (mirrors the
 * runtime \w+ rule in renderMessage).
 */
type NonPlaceholderChar = "{" | "}" | " ";
type IsPlaceholderName<P extends string> = P extends `${string}${NonPlaceholderChar}${string}`
  ? false
  : true;
type Placeholders<S extends string> = S extends `${string}{${infer P}}${infer Rest}`
  ? (IsPlaceholderName<P> extends true ? P : never) | Placeholders<Rest>
  : never;

/**
 * Typed params for a diagnostic: every {placeholder} in its template is a
 * REQUIRED key (missing one is a compile error at the call site). Extra keys
 * are allowed — params are the structured payload, and a site may carry
 * machine-readable data beyond what the message mentions (e.g. the variable
 * name on an assignability error whose message only shows the types).
 */
export type DiagnosticParams<N extends DiagnosticName> = Record<
  Placeholders<(typeof DIAGNOSTICS)[N]["message"]>,
  string | number
> &
  Record<string, string | number>;

/**
 * Render a template. Literal braces in message text are written as {{ and }}
 * (unescaped after substitution, so they can never be misread as
 * placeholders). Throws on a missing param: typed call sites cannot hit
 * this, but an `as any` caller or future untyped path must fail loudly
 * rather than ship the string "undefined" inside a user-facing message.
 */
export function renderMessage(template: string, params: Record<string, string | number>): string {
  const OPEN_SENTINEL = "\u0000";
  const CLOSE_SENTINEL = "\u0001";
  const substituted = template
    .replace(/\{\{/g, OPEN_SENTINEL)
    .replace(/\}\}/g, CLOSE_SENTINEL)
    .replace(/\{(\w+)\}/g, (_, key: string) => {
      const value = params[key];
      if (value === undefined) {
        throw new Error(`renderMessage: missing param '${key}' for template: ${template}`);
      }
      return String(value);
    });
  return substituted
    .replace(new RegExp(OPEN_SENTINEL, "g"), "{")
    .replace(new RegExp(CLOSE_SENTINEL, "g"), "}");
}

/**
 * Build a TypeCheckError from the registry. `loc: null` is a DELIBERATE
 * file-level diagnostic (greppable), never an accident of omission.
 * `overrides.severity` exists for config-driven sites (strict member access,
 * exhaustiveness, undefined names) — the registry carries the default.
 */
export function diagnostic<N extends DiagnosticName>(
  name: N,
  params: DiagnosticParams<N>,
  loc: SourceLocation | null,
  overrides?: { severity?: "error" | "warning" },
): TypeCheckError {
  const entry = DIAGNOSTICS[name];
  return {
    code: entry.code,
    name,
    message: renderMessage(entry.message, params),
    severity: overrides?.severity ?? entry.severity,
    params,
    loc,
  };
}
