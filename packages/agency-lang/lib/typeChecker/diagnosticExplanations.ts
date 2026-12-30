import type { DiagnosticName } from "./diagnostics.js";

/**
 * Long-form explanation per diagnostic, in Markdown.
 *
 * EXHAUSTIVE BY TYPE: `Record<DiagnosticName, string>` — adding a registry
 * entry without an explanation here is a COMPILE error, not a test failure.
 * That is the whole point; never weaken this to Partial or Record<string,…>.
 *
 * A retired/deprecated registry entry STILL needs an explanation here — the
 * docs keep explaining a code a user may still see from an older compiler.
 * Do not "clean up" an entry when a diagnostic is retired.
 *
 * Convention per entry: one short what/why paragraph, then fix guidance.
 * 2-4 sentences for most; longer for high-traffic codes (assignability,
 * undefined names, strict member access, exhaustiveness). A small Agency
 * example is welcome but MUST parse — fence it as ```agency and it is
 * verified by diagnosticExplanations.test.ts. A snippet that shows WRONG
 * code must NOT be tagged ```agency (use a plain fence) so the parser gate
 * skips it. Do NOT quote a raw message template with live {placeholders};
 * write concrete values instead, and keep any braces inside a code span
 * (the leak test rejects an unrendered {word} outside code).
 */
export const DIAGNOSTIC_EXPLANATIONS: Record<DiagnosticName, string> = {
  // ---- AG1: types and aliases ----
  typeParamDefaultOrder: `A type alias lists its type parameters left to right, and — like default function arguments — every parameter with a default must come after the parameters that have none. Otherwise a caller who omits a middle argument leaves a later, required one with no way to be positioned.

**How to fix:** reorder the type parameters so all defaulted ones are last.`,

  returnInThreadValue: `The value of a \`thread\` or \`subthread\` block is the list of messages the block exchanged. A \`return\` inside the block does not change that. It returns from the enclosing function or node, as a \`return\` in an \`if\` body does. So in

\`\`\`
const reply = thread {
  return llm("Say hello.")
}
\`\`\`

\`reply\` is never assigned, and the function ends with the model's reply as its own return value. This differs from a \`guard\` block, where \`return\` does give the block its value.

**How to fix:** declare a variable before the block and assign it inside:

\`\`\`
let reply = ""
thread {
  reply = llm("Say hello.")
}
\`\`\``,

  typeAliasIsItsOwnMember: `A type alias may refer to itself inside a structure. \`type Tree = { kids: Tree[] }\` and \`type Json = string | Json[]\` are both fine, because each use of the name sits inside an object or an array. This fires when the alias is a plain member of its own union, as in \`type A = number | A\`, or reaches itself that way through other aliases. Such a type has no meaning: working out what \`A\` is means working out what \`A\` is first.

The checker treats the alias as \`any\` for the rest of the file, so this is the only error it causes.

**How to fix:** remove the alias from its own union, or put the self-reference inside a structure.`,

  notValueParameterized: `Some type aliases take *value* arguments in parentheses (like a validated length), and some take none. This fires when you passed value arguments to an alias that accepts none.

**How to fix:** drop the parenthesized arguments, or point at the alias you actually meant to parameterize.`,

  tooManyValueArgs: `A value-parameterized alias accepts a fixed maximum number of value arguments, and you supplied more than it declares.

**How to fix:** remove the extra arguments, or check whether you meant a different alias with more parameters.`,

  valueArgsRequired: `This alias is value-parameterized: it needs its value arguments supplied in parentheses before it can be used as a type. Writing the bare name leaves those parameters unfilled.

**How to fix:** call it with its arguments, following the form the message shows for that alias.`,

  tooFewValueArgs: `A value-parameterized alias requires at least some minimum number of value arguments, and you supplied fewer.

**How to fix:** add the missing arguments; the message names how many the alias needs.`,

  unknownTypeAlias: `A type name was used that has no \`type\` declaration in scope and is not a built-in type. The checker resolves every type name against the aliases visible in the file plus its imports.

**How to fix:** declare the alias, import it from the module that defines it, or fix a typo in the name.`,

  typeAliasNotImported: `A type name was used that the checker knows only through an import's signature: a function you imported takes or returns it, so the checker read its shape to type that call. The name itself was never imported, so the generated code has no binding for it, and a validation or schema built from the type fails at run time with \`<Name> is not defined\`.

**How to fix:** add the alias to the import line of the module named in the message, or write the type's shape out where it is used.`,

  bareArmBinderShadowsType: `An un-guarded match arm whose left side is a bare name matches ANY value and binds it to that name — it never tests the type, even when the name is a type in scope. Writing \`Person => ...\` therefore does something very different from testing "is this a Person".

**How to fix:** to test the type and bind, write \`p: Person => ...\`; to test only, write \`is Person => ...\`; to genuinely bind whatever arrives, pick a name that is not a type.`,

  typePatternUnknownType: `A type pattern (\`x is T\`, or a match arm \`p: T\`) named something that is not a type. After \`is\`, a bare identifier is always read as a type reference — the old always-true binder form was retired — so a variable name or a JavaScript class name (like \`Date\`) in that position is an error rather than a silent match-anything.

**How to fix:** if you meant a type, declare or import it. If you meant to bind the value, write \`const name = x\` instead. For JavaScript classes, use \`is object\` or a helper function — type patterns only test Agency types.`,

  castUnrelatedTypes: `A cast \`x as T\` is allowed when the type of \`x\` fits \`T\`, or \`T\` fits the type of \`x\`. A cast between two unrelated types, like \`5 as string\`, is almost always a mistake, so it is refused. A cast changes only what the type checker believes. It does not convert the value.

**How to fix:** if you mean it, go through \`unknown\`: \`x as unknown as T\`.`,

  castResultNotUnwrapped: `A cast changes only what the type checker believes. It does not change the value, so casting a \`Result<Person>\` to \`Person\` would leave a \`Result\` in a variable typed as \`Person\`. Writing \`as unknown as Person\` would compile and be wrong at runtime.

**How to fix:** unwrap the Result first: \`match\` on it, or use \`catch\` to supply a fallback.`,

  castNoSchema: `\`x as T!\` checks the value against the schema of \`T\` at runtime and gives a \`Result\`. Function types have no schema, so they cannot be checked.

**How to fix:** use the unchecked form, \`x as T\`.`,

  castRefusedPosition: `In TypeScript, \`as\` binds looser than arithmetic and comparison: \`a + b as T\` means \`(a + b) as T\`. In Agency today a cast binds tighter, so the same text would mean \`a + (b as T)\`. To keep the two from silently disagreeing, Agency refuses a cast on the right of \`**\`, \`*\`, \`/\`, \`%\`, \`+\`, \`-\`, \`<\`, \`>\`, \`<=\`, \`>=\`, \`in\`, and \`instanceof\`.

**How to fix:** add parentheses to say which grouping you mean. Issue #1088 tracks removing this rule.`,

  castCanPauseInOpaquePosition: `A checked cast to a type with \`@validate\` tags runs validator functions, and a validator can raise an interrupt that pauses the program. When a paused program resumes, the statement it paused in runs again, so Agency lifts anything that can pause onto its own line first. It cannot lift out of the call after \`try\`, a pipe stage, or the right side of \`??=\`, \`||=\` or \`&&=\`. A checked cast to a type with no \`@validate\` tags cannot pause and is allowed in these positions.

**How to fix:** write the cast on its own line and use the variable.`,

  castCanPauseInHandlerBody: `A checked cast to a type with \`@validate\` tags runs validator functions, and a validator can raise an interrupt that pauses the program. A handler body compiles to plain JavaScript with no steps, so it cannot pause, and the hoist pass never rewrites one. Moving the cast to its own line inside the handler does not help. Handlers are how a user rejects an action, so a cast that would pause there is refused rather than compiled. A checked cast to a type with no \`@validate\` tags is allowed here.

**How to fix:** do the cast before the \`handle\` block and use the value inside the handler.`,

  castCanPauseOutsideBody: `A checked cast to a type with \`@validate\` tags runs validator functions, and a validator can raise an interrupt that pauses the program. Code at the top level of a file, and a parameter's default value, run where the program cannot pause and resume. There is no line to move the cast to. A checked cast to a type with no \`@validate\` tags is allowed here.

**How to fix:** do the cast inside a node or a def, and pass the result in.`,

  genericRequiresTypeArgs: `This is a generic type — it is parameterized by other types (like the element type of a list) — and it cannot be used bare. The type arguments are required.

**How to fix:** supply the type arguments in angle brackets, e.g. write the element type the generic wraps.`,

  builtinGenericArity: `A built-in generic type (such as an array or Record) was given the wrong number of type arguments. Each built-in generic takes an exact count.

**How to fix:** supply exactly the number of type arguments the message names.`,

  unknownGenericType: `A generic type name was used with type arguments, but no generic type by that name is defined or imported.

**How to fix:** define or import the generic, or fix the name.`,

  notGenericType: `Type arguments in angle brackets were applied to a name that is not a generic type, so it has no parameters to fill.

**How to fix:** remove the type arguments, or reference the generic type you meant.`,

  tooManyTypeArgs: `A generic type accepts a fixed maximum number of type arguments, and you supplied more than it declares.

**How to fix:** remove the extra type arguments.`,

  tooFewTypeArgs: `A generic type requires at least some minimum number of type arguments, and you supplied fewer.

**How to fix:** add the missing type arguments; the message names how many are needed.`,

  // ---- AG2: assignability and checking ----
  typeNotAssignableInContext: `Agency assigns each value a type and checks that it fits where you use it. This is the assignability error with the surrounding context named (a return, an argument, a field) — the value's type does not fit that slot.

**How to fix:** change one side so they line up — convert the value, widen the declared type, or fix the expression that produced the wrong type. If the value can legitimately be several types, declare the slot as a union.`,

  conditionNotBoolean: `The condition of an \`if\` or \`while\` must be a boolean. Agency does not treat non-boolean values as truthy or falsy, so a number or string here is an error rather than a silent coercion.

**How to fix:** compare explicitly — e.g. \`count > 0\` instead of \`count\`, or \`name != ""\` instead of \`name\`.`,

  unknownProperty: `An object literal (or similar structured value) included a key that the target type does not declare. The checker knows the exact shape the context expects and rejects keys outside it.

**How to fix:** remove the stray key, fix a typo in the key name, or add the field to the target type if it belongs there.`,

  missingAnnotationStrictMode: `In strict mode every variable needs a type annotation; this one has none and its type could not be inferred with certainty. Strict mode trades a little verbosity for catching type mistakes early.

**How to fix:** add an annotation, e.g. \`let total: number = …\`, or turn strict mode off if you do not want this requirement.`,

  typeNotAssignable: `Agency assigns each value a type and checks that the value you store, return, or pass matches the type the destination expects. This error fires when they disagree — for example putting a \`string\` where a \`number\` is required.

**How to fix:** change one side so they line up — convert the value, widen the declared type, or fix the expression that produced the wrong type. If the value can legitimately be one of several types, declare the destination as a union.

\`\`\`agency
def half(n: number): number {
  return n / 2
}

node main() {
  const count: number = 3
  half(count)
}
\`\`\``,

  forLoopIterableType: `A \`for (x in xs)\` loop iterates an array or a Record; the value after \`in\` here is neither. The checker needs a container it knows how to walk.

**How to fix:** iterate an array or Record, or convert the value into one before the loop.

\`\`\`agency
node main() {
  const names = ["ada", "grace"]
  for (name in names) {
    print(name)
  }
}
\`\`\``,

  validatedParamsRequireResult: `A parameter marked with \`!\` validation can short-circuit the call with a failure when the data does not pass. A function that can fail must advertise it in its return type, so its return type must be a \`Result\`.

**How to fix:** change the return type to \`Result<...>\`, or remove the \`!\` validation from the parameters if the call cannot fail.`,

  docStringParamInterpolation: `A function's doc string becomes the tool description sent to the LLM, and that description is fixed before any call happens — so a parameter's runtime value is not available to interpolate into it.

**How to fix:** reword the doc string so it does not depend on the call. The model already sees each parameter's name, type, and \`@param\` text. To give a tool a different description at run time, use \`.describe(...)\`.`,

  docStringNotConstant: `A function's doc string becomes the tool description sent to the LLM. That text is fixed when the file is compiled, so the compiler has to know the value. It knows a constant declared in the same file and set to a string, number, or boolean:

\`\`\`agency
const toolVersion = "2.0"

def greet(name: string): string {
  """
  Greets someone. Version \${toolVersion}.
  """
  return "hello \${name}"
}
\`\`\`

A function call, a \`let\`, an imported name, a calculation such as \`max * 2\`, a field such as \`config.version\`, and a duration or amount such as \`30s\` or \`$5\` are all refused. So is a name the top level sets twice, such as \`const v = "a"\` followed by \`let v = "b"\`.

A node's doc string follows the same rule. It is not sent to the LLM, so the type checker reports the error and the file still compiles.

**How to fix:** declare a \`const\` with the value written out. If the value is only known when the program runs, build the description there with \`.describe(...)\`, and pass the new tool to the model:

\`\`\`agency
let userName = "Ada"

def greet(name: string): string {
  """
  Greets someone.
  """
  return "hello \${name}"
}

node main() {
  const greetTool = greet.describe("Greets someone on behalf of \${userName}.")
  return llm("Greet Grace", tools: [greetTool])
}
\`\`\``,

  unionFieldNotOnEveryMember: `The value has a union type, and the field you accessed exists on some members of the union but not all. Reading it directly would be unsafe on the members that lack it.

**How to fix:** narrow the value first — for example with a guard that establishes which member you have — then access the field inside that narrowed branch.`,

  failureMessageNotString: `Every failure carries a string message, because anything that shows a failure to a person or to a model prints that message. The first argument to \`failure()\` is that message.

**How to fix:** pass a sentence, and put any structured detail in the second argument.

\`\`\`agency
def parseConfig(path: string): Result {
  return failure("Bad syntax in the config file", { line: 4 })
}
\`\`\``,

  failureDataNotObject: `A failure's second argument is its structured data, which callers read as \`.data.someField\`. That only makes sense for an object.

**How to fix:** wrap the value in an object, or fold it into the message.

\`\`\`agency
def parseConfig(path: string): Result {
  return failure("Bad syntax in the config file", { line: 4 })
}
\`\`\``,

  failureNeedsData: `The function's return type names a data type, so every failure it returns has to supply that data. Otherwise the type says the data is there when it is not, and a caller reading a field off it gets null with nothing to explain why.

**How to fix:** pass the data as a second argument, or add \`| null\` to the data type to allow a failure without it.

\`\`\`agency
type ParseFailure = { line: number }

def loadConfig(path: string): Result<string, ParseFailure | null> {
  if (path == "") {
    return failure("No config file was named")
  }
  return failure("Bad syntax in the config file", { line: 4 })
}
\`\`\``,

  tryLlmReturnsText: `An \`llm()\` call takes its output type from the place its value goes, such as a declared variable or a function's return type. \`try\` stands between the call and that place, so \`try llm(...)\` asks the model for text and gives a \`Result<string>\`, whatever type you declare.

**How to fix:** put the \`llm()\` call in a function that returns the type you want, and use \`try\` on that function.

\`\`\`agency
type Count = { n: number }

def countToThree(): Count {
  return llm("Count to three.")
}

node main() {
  const result: Result<Count> = try countToThree()
}
\`\`\``,

  resultDataNotObject: `A \`Result\`'s second type parameter is the failure's structured data, which callers read as \`.data.someField\`. That only makes sense for an object. The failure's message is always a string and is never named in the type, so \`Result<T, string>\` says "fails with string data", which no \`failure()\` call can produce.

**How to fix:** drop the second parameter if the failure carries no data, or name an object type.

\`\`\`agency
def half(x: number): Result<number> {
  if (x % 2 != 0) {
    return failure("Number must be even to be halved")
  }
  return success(x / 2)
}
\`\`\``,

  failureSplatArgument: `Every \`failure()\` call inside a function gets a third argument appended by the compiler, carrying the checkpoint, the function name, and the call's arguments. That argument is positional. A splat expands to a number of arguments the compiler cannot know, so it would push the appended one out of its slot and the failure would lose the state it needs to resume.

**How to fix:** pass the message and the data directly.

\`\`\`agency
def lookup(id: string): Result {
  return failure("no record for that id", { id: id })
}
\`\`\``,

  resultBranchFieldAccess: `A \`Result\` is either a success or a failure, and the field you accessed only exists on one of those branches. Reading it without first checking which branch you have would be unsafe.

**How to fix:** guard with \`if (isSuccess(r))\` or \`if (isFailure(r))\`, use \`r catch …\`, or handle both arms with \`match\`.

\`\`\`agency
node main() {
  const r = compute()
  if (isSuccess(r)) {
    print(r.value)
  }
}
\`\`\``,

  dimensionMismatch: `Agency tracks physical dimensions (like duration versus size) on some values and refuses arithmetic that mixes incompatible ones, the way you cannot add seconds to bytes. This caught an operation on two different dimensions.

**How to fix:** operate on values of the same dimension, or convert one so both agree before combining them.`,

  propertyDoesNotExist: `The property you accessed is not declared on the value's type. The checker knows the type's shape and only allows the fields it declares.

**How to fix:** fix a typo in the property name, access a field the type actually has, or add the field to the type if it belongs there.`,

  notAllPathsReturn: `The function declares a return type, so every path through its body must produce a value — but at least one path (often a missing \`else\`, or a fall-through past a loop) reaches the end without returning.

**How to fix:** add a \`return\` on the path that is missing one, or a final \`return\` that covers the fall-through.`,

  // ---- AG3: interrupts, effects, and handlers ----
  handlerParamValidated: `Handler parameters carry the payload of an interrupt, and the \`!\` validation syntax is not allowed on them. Validation there would run at a point in the flow where a failure has nowhere safe to go.

**How to fix:** drop the \`!\` from the handler parameter and validate the data inside the handler body if you need to.`,

  effectDeclaredTwice: `An effect was declared more than once in the same file. Each effect name should be introduced by a single declaration so its payload shape has one definition.

**How to fix:** remove the duplicate declaration.`,

  effectPayloadConflict: `Two declarations of the same effect disagree about its payload type. Every declaration of an effect must agree on the data it carries.

**How to fix:** make the declarations match, or consolidate them into one.`,

  namedArgsOnRaise: `\`raise\` and \`interrupt\` take their payload positionally, not as named arguments. Their data is a single positional value.

**How to fix:** pass the data positionally, e.g. \`raise MyEffect(payload)\`.`,

  alwaysUnknownField: `An \`@always\` or \`@alwaysUnder\` tag names a field that the effect's payload does not declare. The tag can only pin fields the interrupt actually carries.

\`\`\`
@always(nam)
effect app::env { name: string }
\`\`\`

**How to fix:** name a field from the payload type, or add the field to the payload.`,

  alwaysPrefixNotList: `\`@alwaysPrefix\` pins the leading items of a list, and the approval prompt asks how many. The field it names must be a list that every interrupt of the effect carries, so a list that may be \`null\` does not qualify.

\`\`\`
@alwaysPrefix(command)
effect app::run { command: string, args: string[] }
\`\`\`

**How to fix:** name a list field, such as \`@alwaysPrefix(args)\`, or use \`@always\` for a field that is not a list.`,

  alwaysBadArgument: `Each argument to \`@always\` or \`@alwaysUnder\` must be a bare field name, and no field may be named twice across the two tags. Strings, calls, and other expressions are not field names.

\`\`\`
@always("name")
effect app::env { name: string }
\`\`\`

**How to fix:** write \`@always(name)\`, and name each field in only one of the two tags.`,

  alwaysRepeatedTag: `The same tag appears more than once on one effect declaration. Each of \`@always\` and \`@alwaysUnder\` may appear at most once; list every field in that one tag.

\`\`\`
@always(a)
@always(b)
effect app::x { a: string, b: string }
\`\`\`

**How to fix:** merge them into one tag, e.g. \`@always(a, b)\`.`,

  alwaysScopeConflict: `Two tagged declarations of the same effect disagree about which fields an "always approve when" rule pins. Every tagged declaration must name the same fields with the same tag; an untagged declaration inherits the tagged scope and is fine.

**How to fix:** make the tags match, or drop the tag from one declaration so it inherits the other.`,

  alwaysStrayTag: `An \`@always\` or \`@alwaysUnder\` tag ended up on something other than an effect declaration, such as a function, a type, or an import. These tags only describe an effect's approval scope.

**How to fix:** move the tag so it sits directly above the \`effect\` line it describes.`,

  rejectionAsCondition: `When an interrupt is rejected, the function that raised it returns a failure. A failure is an object, so it counts as true. A condition on that function runs its body after the person says no:

\`\`\`
if (confirmDelete()) {   // AG3032
  deleteFiles()          // would run after a rejection
}
\`\`\`

Turn the failure into \`false\` with \`catch\`, and keep the parentheses:

\`\`\`agency
def confirmDelete(): boolean {
  return interrupt("Delete the files?")
  return true
}

node main() {
  if ((confirmDelete() catch false)) {
    print("deleted")
  }
}
\`\`\`

Without them, \`confirmDelete() catch false && ready\` means \`confirmDelete() catch (false && ready)\`. For a function that returns a boolean, \`confirmDelete() == true\` works too.

A function can return such a failure when it raises an interrupt itself. It also can when it has \`return f()\` or \`f()?\`, and \`f\` can. A function that checks the result with \`isSuccess\` or \`isFailure\` can be a condition.

A decorator does not change the answer. The call is refused even when a decorator on the function turns the rejection into \`false\`, because many decorators return the failure unchanged and the compiler does not check which kind yours is. Write \`(confirmDelete() catch false)\` there too.

The left side of \`&&\` and \`||\` is always a condition, so \`confirmDelete() && deleteFiles()\` is refused too. This check runs whether or not the type checker is on, and \`// @tc-ignore\` does not turn it off. It does not see a result stored in a variable, a method call, or \`confirmDelete() != false\`.`,

  capabilityUnknown: `A \`@capabilities\` tag names something that is not a capability. The names are fixed: \`fileRead\`, \`fileWrite\`, \`network\`, \`subprocess\`, \`env\`, \`terminal\`, and \`llm\`. Each one is a part of the host that a platform may lack, so a program cannot add to the list.

\`\`\`
@capabilities(flies)
def load(path: string): string { ... }
\`\`\`

**How to fix:** write the name the message suggests, \`@capabilities(fileRead)\` here.`,

  capabilitiesBadArgument: `Each argument to \`@capabilities\` must be a bare capability name. Strings, calls, and other expressions are not names.

\`\`\`
@capabilities("fileRead")
def load(path: string): string { ... }
\`\`\`

**How to fix:** write \`@capabilities(fileRead)\`.`,

  capabilitiesRepeatedTag: `\`@capabilities\` appears more than once on one function or node. It may appear once; list every capability in that one tag.

\`\`\`
@capabilities(fileRead)
@capabilities(network)
def sync(path: string): string { ... }
\`\`\`

**How to fix:** merge them: \`@capabilities(fileRead, network)\`.`,

  capabilitiesConflict: `RETIRED. The \`@capabilities\` tag used to sit on effect declarations, and two declarations of one effect could carry tags that disagreed. The tag now sits on a \`def\` or a \`node\`, where one declaration has one tag, so there is nothing left to disagree.

**How to fix:** nothing. If you suppressed it with \`// @tc-ignore AG3027\`, remove the suppression.`,

  capabilitiesStrayTag: `A \`@capabilities\` tag ended up on something other than a function or a node: an effect declaration, a type, a constant, a bare call, or nothing at all. The tag says what a function needs from the host, and only a \`def\` or a \`node\` carries it. A wrapper that calls a tagged function needs no tag of its own; it inherits the need through the call.

\`\`\`
@capabilities(subprocess)
effect app::shell { command: string }
\`\`\`

**How to fix:** move the tag so it sits directly above the \`def\` or \`node\` that asks the host for the capability. For an effect, that is the function that raises it.`,

  platformLacksCapability: `The program is being compiled for a platform (\`--platform\`, or \`platform\` in agency.json) that lacks a capability one of its functions needs. A function needs what its own \`@capabilities\` tag names and what the functions it calls need. The lines after the message show the calls from the node or exported function to the function whose tag carries the capability. The browser platform, for example, has no \`fileRead\`, so a node that calls \`read\` cannot run there. A handler does not help: approving the read would not make the browser able to do it.

**How to fix:** take the call out of the program for that platform, or compile for a platform that has the capability.`,

  effectDataMissing: `The effect declares a payload, but this \`raise\`/\`interrupt\` supplied none. A declared payload is required at the raise site.

**How to fix:** pass the data the effect expects.`,

  effectDataFieldMissing: `The effect's payload is a structured type, and a required field of it was not supplied at the raise site.

**How to fix:** add the missing field to the payload you pass.`,

  effectDataFieldWrongType: `A field of the effect's payload was supplied with a value whose type does not match what the effect declares for that field.

**How to fix:** pass a value of the declared type for that field.`,

  effectDataMismatch: `The payload supplied at the raise site does not match the shape the effect declares. The whole value, not just one field, is off.

**How to fix:** construct the payload to match the effect's declared type.`,

  unhandledInterrupts: `This function may raise interrupts, but it is called from a place that is not inside a matching handler. An unhandled interrupt at runtime has no \`handle\` block to receive it. This is a warning because the handler may be installed dynamically at a point the checker cannot see.

**How to fix:** wrap the call in a \`handle\` block for the effects it may raise, or confirm a handler is installed higher up.`,

  handlerBodyRaises: `RETIRED. Handler functions may raise interrupts: a handler never hears its own raises (the dispatcher skips the executing handler entry), so the recursion this diagnostic guarded against cannot happen. The raise is decided by the rest of the chain — an outer handler or an explicit \`with approve\` — and a raise nothing settles is rejected with an explanatory message, because a handler cannot pause to ask the user.

**How to fix:** nothing — code this diagnostic used to flag is now legal. If you suppressed it with \`// @tc-ignore AG3010\`, remove the suppression. See the handlers guide for the full rules.`,

  interruptInCallback: `Callbacks fire as side effects at points where execution cannot pause, so their body may not \`interrupt\` — an interrupt would need to stop the run to ask the user something, which a callback has no way to do.

**How to fix:** move the \`interrupt\` into the calling node or function. If you only wanted a runtime budget check, use a runtime guard instead.`,

  raisesNotAnEffectSet: `A \`raises\` clause must name an effect set, but the reference given is declared as a plain \`type\`, not an \`effectSet\`. The two are different: only an effect set enumerates raisable effects.

**How to fix:** declare the reference with \`effectSet\` instead of \`type\`, or use an inline effect set in angle brackets.`,

  raisesExceeded: `The function or node raises an effect that its own \`raises\` clause does not list. The clause is a contract: it must cover every effect the body can raise.

**How to fix:** add the effect to the \`raises\` clause, or stop raising it.`,

  valueMayRaiseAnyEffect: `A value is being used where the target type limits which effects may be raised, but the value's own type has no \`raises\` clause — so it could raise anything, which exceeds that limit.

**How to fix:** add a \`raises\` clause to the value's type so the checker can see it stays within bounds.`,

  valueEffectExceedsRaises: `A value raises an effect that the target type's \`raises\` clause does not allow. The target restricts the effect set, and this value steps outside it.

**How to fix:** add the effect to the target type's clause, or use a target type that permits it.`,

  // ---- AG4: names, scope, and reserved words ----
  shadowsImportedFunction: `A local name here has the same name as a function you imported, so the local shadows the import within this scope. That is legal but often unintended, so it is flagged as a warning.

**How to fix:** rename the local if you meant to keep using the import, or ignore the warning if the shadow is deliberate.`,

  reservedBuiltinRedefined: `The name is a reserved built-in and cannot be redefined. Built-ins are part of the language surface; redefining one would make its ordinary uses ambiguous.

**How to fix:** choose a different name for your definition.`,

  reservedBuiltinTypeRedefined: `The name is a reserved built-in type and cannot be redefined for the same reason built-in functions cannot: its ordinary uses must stay unambiguous.

**How to fix:** pick a different type name.`,

  undefinedFunction: `A function was called that has no definition in scope and is not a built-in. The checker resolves every call against the functions visible in the file plus its imports.

**How to fix:** define the function, import it from the module that provides it, or fix a typo in the call.`,

  importNameNotFound: `An import names a symbol that its target Agency module does not define. The checker resolves every \`import { ... }\` (and \`import node { ... }\`) against the actual exports of the file it points to, so a name the file never declares — often a typo, or a symbol that was renamed or removed — is an error.

**How to fix:** import a name the module actually defines, correct the spelling, or add the missing definition to the target file. Unlike an undefined bare call (which might be an uncatalogued JavaScript global), an Agency import is unambiguous, so this always errors.`,

  importModuleNotFound: `An import points at a module that does not resolve to any file. The path — a relative \`./…\` path, a \`std::\` module, or a \`pkg::\` package — was resolved the same way the compiler resolves it, and nothing exists there.

**How to fix:** correct the path, create the missing file, or install the package that provides it. Agency imports must resolve to a real module.`,

  sandboxImportRefused: `The code was checked the strict way, \`typecheck(source, strict: true)\`, which is for code that will run sandboxed. Sandboxed code may import \`std::\` modules and \`.agency\` files inside its own directory, and nothing else. A TypeScript or JavaScript file, a Node module, a \`pkg::\` package, and a compile-time splice are all refused, because none of them raise interrupts and so nothing could ask before they run.

\`compile\` and \`runFile\` refuse the same things, so this error means the code could not have run.

**How to fix:** import the function from a \`std::\` module, or move the code it needs into an \`.agency\` file beside it.`,

  importNameNotExported: `An import names a symbol that its target module defines but does not \`export\`. A plain \`import { ... }\` can only see \`export\`ed functions, types, and constants — a bare \`def\`/\`type\` without \`export\` is module-private. (Nodes are the exception: they are importable without \`export\`.) The compile path already rejects this; the type checker reports it too.

**How to fix:** add the \`export\` keyword to the definition in the target file, or import a symbol that is exported.`,

  reassignToConst: `A \`const\` binding is fixed after its initial value: it cannot be reassigned. This assignment targets a name that was declared \`const\`.

**How to fix:** declare it with \`let\` if it needs to change, or assign to a different variable.

\`\`\`agency
node main() {
  let count = 0
  const limit = 10
  count = count + 1
}
\`\`\``,

  reservedBlockKeyword: `This keyword introduces a block directly — you write it followed by braces (or parentheses then braces) — and it does not support an \`as\` binding, because there is nothing to bind. The \`as\` here is not valid on this block form.

**How to fix:** write the block without \`as\`, e.g. the keyword followed immediately by its \`{ ... }\` body.`,

  sandboxForbiddenProperty: `Under \`--agency-only\` (\`typechecker.jsGlobals: "sandbox"\`), a program may not read \`constructor\`, \`prototype\`, or \`__proto__\` from a value, spelled or as a string-literal key. Those property names walk from any value to JavaScript's \`Function\` and the prototype chain, which is a way for pure Agency code to reach the host with no interrupt. This is a best-effort compile-time catch; the runtime backstop is code-generation-from-strings being disabled.`,
  codeFromString: `Agency refuses the spelled-out ways to turn a string into running code, in every program, with or without \`--agency-only\`. Code built from a string at run time raises no interrupt, no policy sees it, and it is not split into steps, so a resume can run it again.

\`\`\`ts
const total = eval("1 + 2")                          // AG4014
const add = new Function("a", "b", "return a + b")   // AG4014
const run = globalThis.eval                          // AG4014
const g = globalThis                                 // AG4014
const make = total.constructor.constructor           // AG4014
\`\`\`

\`globalThis\` may only be used to read a member by name, such as \`globalThis.Math\`. \`.constructor.constructor\` on any value is \`Function\`.

**How to fix:** write the code directly. To write code with code, use a splice (\`$( ... )\`) or a template, which run when the program is compiled. A function you define or import under the name \`eval\` or \`Function\` is not refused.

This check reads what the source spells. It is not a security boundary: a property key built at run time gets past it. To run code you do not trust, use \`--agency-only\`.`,

  parameterRedeclared: `A \`let\` or \`const\` inside a function or node body reuses the name of one of its parameters. Parameters and locals live in different slots at runtime, and a read after the redeclare still resolves to the parameter slot, so the new value would silently never be seen.

Assign to the parameter instead (\`u = { tag: "b", n: 1 }\`), or give the local a different name.`,
  loopVariableReassigned: `A \`for\` loop's variable cannot be given a new value inside its loop. The loop passes the item in again when a paused program resumes, so a new value would be lost.

\`\`\`agency
for (n in [1, 2]) {
  n += 10                // AG4016
  const changed = n + 10 // use a new variable
}
\`\`\`

Setting a field of the item, as in \`task.done = true\`, is allowed, because it changes the item and not the variable. A block inside the loop, such as \`map(xs) as x { ... }\`, may declare its own variable with the same name and assign that.

This check runs whether or not the type checker is on.

**How to fix:** declare a new variable for the changed value.`,

  loopVariableRedeclared: `A \`let\` or \`const\` inside a \`for\` loop reuses the name of the loop's variable. Every read of that name in the loop gets the loop's item, so the new value would never be seen.

\`\`\`agency
for (n in [1, 2]) {
  let n = 99          // AG4015
  const changed = 99  // use another name
}
\`\`\`

A name that a destructuring pattern or a \`match\` arm binds counts as a declaration too. A block inside the loop, such as \`map(xs) as x { ... }\`, has its own variables, so it may declare the name again.

This check runs whether or not the type checker is on.

**How to fix:** give the new variable a different name.`,
  undefinedVariable: `The type checker walks every scope — nodes, function bodies, blocks — and resolves each name to a declaration. This error means a name was used with no \`let\`, \`const\`, parameter, or import that introduces it in reach.

**How to fix:** declare it before use (\`let x = …\` / \`const x = …\`), fix a typo in the name, or import it if it lives in another module. Agency has no implicit variables: a bare assignment like \`x = 5\` without a prior \`let\`/\`const\` is not a declaration.`,

  // ---- AG5: match and narrowing ----
  matchNotExhaustive: `A \`match\` over a union or Result must handle every case the scrutinee can take; the checker computes the set of arms you covered and reports the ones missing. An unhandled case would fall through at runtime with no branch to run.

**How to fix:** add an arm for each listed missing case, or add a wildcard \`_\` arm if a catch-all is genuinely what you want.

\`\`\`agency
node main() {
  const r = compute()
  match (r) {
    is success(v) { print(v) }
    is failure(e) { print(e) }
  }
}
\`\`\``,

  // ---- AG6: calls, tools, and LLM usage ----
  regexInStructuredOutput: `An \`llm()\` call returns its result as structured JSON, and a \`regex\` value has no JSON representation the model can produce — so \`regex\` may not appear anywhere in an \`llm()\` output type.

**How to fix:** return the matched text as a \`string\` (or another JSON-friendly type) and build the regex yourself afterward.`,

  partialRequiresNamedArgs: `\`.partial()\` binds arguments by name so it is unambiguous which parameters you are fixing. It does not accept positional arguments.

**How to fix:** name the arguments, e.g. \`fn.partial(a: 5)\`.`,

  unknownPartialParameter: `A \`.partial()\` call named a parameter that the function does not have. Binding an unknown parameter has no meaning.

**How to fix:** bind one of the function's real parameters (the message lists them), or fix a typo.`,

  partialArgNotAssignable: `An argument passed to \`.partial()\` has a type that does not match the parameter it binds. A partially-applied argument must still satisfy the parameter's type.

**How to fix:** pass a value of the parameter's declared type.`,

  namedArgsOnBuiltinMethod: `Built-in methods take their arguments positionally; named arguments are only supported on Agency-defined functions. This call used names on a built-in method.

**How to fix:** pass the arguments positionally.`,

  methodArityExact: `A built-in method was called with the wrong number of arguments; this method takes an exact count.

**How to fix:** pass exactly the number of arguments the message names.`,

  methodArityAtLeast: `A built-in method was called with too few arguments; it requires at least a minimum number.

**How to fix:** supply at least the number of arguments the message names.`,

  methodArityRange: `A built-in method accepts a range of argument counts, and this call fell outside it.

**How to fix:** pass a number of arguments within the range the message names.`,

  builtinMethodArgNotAssignable: `An argument to a built-in method has a type that does not match the parameter it fills.

**How to fix:** pass a value of the expected type.`,

  namedArgsOnlyAgencyFunctions: `Named arguments work only with functions defined in Agency. The target here is not one of those (for example a built-in or an imported host function), so its arguments must be positional.

**How to fix:** pass the arguments positionally.`,

  namedArgNotAccepted: `A named argument was supplied that the function does not declare. The checker knows the function's parameter names and rejects names outside that set.

**How to fix:** use one of the function's declared parameter names (the message lists the allowed ones), or fix a typo.`,

  duplicateNamedArg: `The same named argument was supplied twice in one call. Each parameter can be bound at most once.

**How to fix:** remove the duplicate.`,

  namedArgTypeMismatch: `A named argument's value has a type that does not match the parameter's declared type.

**How to fix:** pass a value of the expected type for that parameter.`,

  blockArgNotAccepted: `A block argument (a trailing \`{ ... }\`) was passed to a function that does not declare a block parameter.

**How to fix:** remove the block, or call a function that takes one.`,

  callArityExact: `A function was called with the wrong number of positional arguments; it takes an exact count.

**How to fix:** pass exactly the number of arguments the message names.`,

  callArityAtLeast: `A function was called with too few positional arguments; it requires at least a minimum number.

**How to fix:** supply at least the number of arguments the message names.`,

  callArityRange: `A function accepts a range of argument counts (some parameters have defaults or are variadic), and this call fell outside that range.

**How to fix:** pass a number of arguments within the range the message names.`,

  argNotAssignable: `A positional argument's type does not match the parameter it fills. Each argument must be assignable to its parameter's type.

**How to fix:** pass a value of the expected type, or adjust the parameter's type if the call is correct.`,

  splatMustBeArray: `A splat argument (\`...xs\`) spreads an array's elements into positional arguments, so the splatted value must be an array. This value is not.

**How to fix:** splat an array, or convert the value into one first.`,

  splatElementNotAssignable: `The array being splatted has an element type that does not match the parameters the elements would fill.

**How to fix:** splat an array whose element type matches the target parameters.`,

  pipeSlotNotAssignable: `A pipe feeds its left-hand value into a slot on the right, and that value's type does not match the slot's type.

**How to fix:** pipe a value of the slot's type, or transform it before the pipe.`,

  splatAfterNamedArg: `A splat argument cannot come after a named argument in a call. The splat fills positional slots, and those are resolved before names.

**How to fix:** move the splat ahead of any named arguments.`,

  positionalAfterNamedArg: `Once a call uses a named argument, every following argument must also be named — a positional argument cannot come after a named one.

**How to fix:** move positional arguments before the named ones, or name them too.`,

  unknownNamedArg: `A named argument in this call does not correspond to any parameter of the function. The message lists the names the call may use.

**How to fix:** use one of the listed parameter names, or fix a typo.`,

  namedArgConflictsPositional: `A parameter was filled both positionally and by name in the same call, so it is bound twice.

**How to fix:** supply the argument once — either positionally or by name, not both.`,

  positionalFeedsNamedVariadic: `A positional argument would feed a variadic parameter that is also being bound by name in the same call. The parameter cannot collect positionals and take a named value at once.

**How to fix:** bind the variadic parameter one way — either by name or with positional arguments.`,

  toolRequiredParamUnbound: `A function passed as a tool has a required function-typed parameter that is still unbound. The LLM cannot supply a function value, so a required function parameter must be fixed before the function becomes a tool.

**How to fix:** bind it first with \`.partial(...)\` — e.g. \`fn.partial(callback: myImpl)\` — then pass the result as the tool.`,

  toolRequiredParamUnboundTyped: `This is the same problem as an unbound required function-typed tool parameter, with the parameter's function type shown. The LLM cannot provide a function value, so the parameter must be bound before the function is used as a tool.

**How to fix:** bind it with \`.partial(...)\` before passing the function as a tool.`,

  toolIsNotAFunction: `An entry in an \`llm()\` call's \`tools\` list is a plain value such as a string or a number. Only functions can be tools, and the call would fail when it runs.

The usual cause is a local variable with the same name as an imported function. In \`const summary: string = llm("...", tools: [summary])\`, the name \`summary\` inside the list means the new local, not the import.

**How to fix:** rename the local variable, or import the function under another name with \`import { summary as summaryTool }\`.`,

  toolOptionalParamsDropped: `A function passed as a tool has optional function-typed parameters that the LLM cannot fill, so they are dropped and the tool runs with each parameter's declared default. This is a warning, not an error, because a default exists — but the body must be prepared to run without those functions.

**How to fix:** confirm the defaults are correct for the tool use, or bind the parameters explicitly with \`.partial(...)\` if you need specific implementations.`,

  saveDraftAtTopLevel: `\`saveDraft(v)\` records a best-so-far value for the scope that calls it, so an enclosing \`guard(...)\` can return that value if it trips. At module top level there is no enclosing scope: nothing could ever read the draft, and the runtime rejects the call for the same reason.

**How to fix:** move the \`saveDraft\` call inside the function, node, or \`guard\` block whose result it is a draft of.`,

  finalizeInterrupts: `An interrupt pauses the program and waits for an answer. When the answer arrives, the program resumes from the paused step. A finalize block runs while an abort shuts its scope down, so there is no step to resume from. That is why a finalize cannot interrupt, and cannot call a function that interrupts.

The check follows calls into functions defined in your own files. It cannot see into imported functions. If an imported function interrupts inside a finalize at runtime, the finalize counts as failed and the scope falls back to its saved draft.

**How to fix:** only compute values inside the finalize, using the variables you already have. If you need to ask the user something, ask in the normal body, before the work that can trip.`,

  finalizeDuplicate: `When a scope is stopped, one finalize computes its partial result. A second finalize block would leave the result ambiguous.

**How to fix:** combine the logic into one finalize block. Branch inside it if you need to.`,

  finalizeNotTopLevel: `A finalize is a declaration, not a statement. If the scope has one, it is always active. Nesting it inside an \`if\`, a loop, or a match arm would arm it conditionally, and the language would then need to track whether it was armed. The language avoids that bookkeeping.

**How to fix:** move the finalize to the top level of the function or block body. Put it last, by convention. Branch inside the finalize instead.`,

  finalizeSaveDraft: `Inside a finalize, you are computing the scope's partial result right now. The value the finalize returns is that result. Saving a draft there does nothing.

**How to fix:** \`return\` the value from the finalize instead of calling \`saveDraft\`.`,

  finalizeInNode: `An enclosing \`guard\` consumes salvaged partial results, and a guard cannot span nodes. Above a node there is only the graph engine, and the graph engine does not consume partials. A finalize declared directly in a node body would compute a value nobody reads.

**How to fix:** put the finalize inside the function or \`guard\` block that does the guarded work.`,

  finalizeReturnShape: `Suppose a guard stops a call that sits inside a return expression. The surrounding expression consumes the stopped call's result before any check can run: the result gets concatenated, wrapped in an array, and so on. The finalize would be skipped and the function would return garbage.

A direct \`return f(x)\` is safe, because the compiler intercepts it. Method and index calls do not count as direct: \`return obj.method()\` and \`return arr[i]()\` need the same fix as any other complex return. Nothing more complex than a single direct call can be intercepted without changing evaluation order.

**How to fix:** assign the call to a local first, then return the local:

\`\`\`agency
def f(): string {
  const part = verify()
  return "combined: " + part

  finalize {
    return "partial: " + part
  }
}
\`\`\``,

  finalizeBinderCollision: `A finalize body runs in the same variable scope as the function or block it belongs to. The \`as\` binder adds one extra name: the scope's saved draft. If that name already belongs to a parameter or local, references inside the finalize could not tell the two apart, and the draft would silently win or lose depending on compilation details.

**How to fix:** rename the binder. Any name not already used in the scope works: \`finalize as draft { ... }\`.`,

  finalizeBinderArity: `The \`as\` clause on a finalize binds what the abort yields to the block, and the abort yields exactly one thing: the scope's saved draft (or null when nothing was saved). There is no second value to bind, so a parameter list has no meaning here. The shared block-argument grammar is why the parser accepts the list at all.

**How to fix:** keep one binder: \`finalize as draft { ... }\`. Everything else the finalize needs is already in scope as ordinary locals.`,

  requiredParamAfterDefault: `Arguments bind to parameters left to right, so a call can only ever leave off the LAST arguments. If a parameter without a default comes after one with a default, an omitted argument would fill the defaulted parameter and silently leave the required one empty — for example \`node t(a: string = "x", b: string)\` called as \`goto t("only")\` would set \`a\` and leave \`b\` undefined.

**How to fix:** move parameters with defaults to the end of the parameter list.`,

  // ---- AG7: static init, config, and imports ----
  exportRequiresStaticConst: `Only \`static const\` declarations can be exported from a module. A plain \`const\`, \`let\`, or other declaration is per-run state and is not part of a module's public surface.

**How to fix:** declare the exported value as \`static const\`, or remove the \`export\`.`,

  bannedBuiltinInStaticInit: `Static initializers run once at process startup, before any per-run state exists — so they may not call built-ins that need a running agent (LLM calls, I/O, and similar). This static init calls one of those.

**How to fix:** move the call into a node, or into a function called from a node, where per-run state is available.`,

  interruptingCallInStaticInit: `A \`static\` initializer calls a function that can raise an interrupt. A static initializer runs once at process startup, before any run exists. If a policy (\`--policy\`, \`--approve\`) approves the interrupt, the call goes ahead. Otherwise the interrupt needs a person to answer it, which means pausing the run and saving a checkpoint, and there is no run to pause: the call fails with "Cannot create checkpoint". The same applies to a function the initializer hands to another call, as in \`helper(read)\`.

This is the same problem as writing \`interrupt\` directly in the initializer, one call away.

**How to fix:** move the call into a node body, or answer the interrupt where it is raised: \`static const home = env("HOME") with approve\`.`,

  interruptInStaticInit: `Interrupts pause the per-run execution stack, but static initializers run once at startup before any run has begun — there is no stack to pause. So \`interrupt(...)\` is not allowed in a static initializer.

**How to fix:** move the \`interrupt\` into a node body.`,

  staticReassignedAtTopLevel: `Statics are immutable after they initialize, so a static cannot be reassigned at module top level. Reassigning one would break the guarantee that its value is fixed for the whole process.

**How to fix:** use a global (\`const\` or \`let\` without \`static\`) if you need a value that changes.`,

  staticMutatedViaMethod: `Statics are deep-frozen after initialization, so mutating one through a method (like \`.push(...)\`) at module top level is not allowed — the frozen value rejects the change.

**How to fix:** use a global (\`const\` or \`let\` without \`static\`) if you need a mutable value.`,

  conflictingMarkers: `A function was marked both \`destructive\` and \`idempotent\`, but those markers contradict each other: destructive means a retry can cause additional effects, while idempotent means a retry is safe to repeat. A function cannot be both.

**How to fix:** keep the one marker that describes the function and remove the other.`,

  publicNodeName: `A node was marked \`public\`, but only two public nodes have a meaning. \`public node tools\` returns the functions another agent may call, and \`public node chat\` answers a message from another agent. A program served with \`agency listen\` reaches no other node.

**How to fix:** rename the node to \`tools\` or \`chat\`, or remove \`public\`.`,

  publicNodeParams: `A \`public\` node has the wrong parameters. The agent server calls these nodes itself and passes fixed arguments: \`tools\` gets the caller, and \`chat\` gets the caller and the message.

\`\`\`agency
import { Caller } from "std::connect"

public node tools(caller: Caller) {
  return []
}

public node chat(caller: Caller, message: string) {
  return llm(message)
}
\`\`\`

**How to fix:** declare the parameters as shown above.`,

  valueArgNotStatic: `A value-parameterized type was instantiated with a plain top-level variable, a parameter, or a local. The validator the compiler generates for a type is module-level JavaScript, and it names a value argument as a bare identifier. A \`static const\` and an imported name are identifiers there. A plain top-level variable lives in the global store and a parameter or local lives on the stack frame, so the generated code cannot reach them and the program would crash at validation time. What works is a literal, a \`static const\`, an imported name, or a value parameter of the enclosing type alias (\`type Above(floor: number) = GreaterThan(floor)\`). A value parameter's default follows the same rule, and may also name an earlier parameter of the same alias.

Mark the variable \`static const\`, or pass a literal:

\`\`\`agency
static const minAge: number = 5
type Adult = GreaterThan(minAge)
\`\`\``,
  // ---- AG8: code templates and holes ----
  spliceTopLevelStatement: `A splice at the top level of a file adds the generator's output to the file, so that output is held to the same rule as anything you write there yourself: top-level code runs at initialization and cannot branch, loop, or wait.

**How to fix:** have the generator return declarations (\`node\`, \`def\`, \`type\`), bindings, or plain calls. If it needs to branch, put the branching inside a \`def\` it declares, or splice it inside a node body instead.`,

  topLevelStatementNotAllowed: `Code at the top level of a file runs when the module is initialized, not when a node executes. That phase has no way to branch, loop, or wait, so a statement that controls execution has nothing to control.

**How to fix:** move it inside a node or a function. Top-level code may declare things (\`node\`, \`def\`, \`type\`, imports), bind values (\`const x = 1\`), and call functions for their effect (\`print("ready")\`) — nothing else.`,

  topLevelHandlerNotAllowed: `A handler guards the code it wraps. At the top level of a file there is no execution to guard: the module is only being initialized, and a handler registered there would never see the interrupts it was written for.

**How to fix:** move the \`handle\` block inside the node or function whose work it should guard.`,

  templateNameNotDefined: `A template is checked before anything fills it, so a hole is opaque: the checker cannot see what will arrive there, and neither can the code around it.

This also covers names from the file the template is written in. A template becomes its own program — \`toSource\` prints it and \`runCode\` compiles the print — and the surrounding file is not there when that happens.

**How to fix:** keep each fragment self-contained. Move the code that defines the name into the template, or move the code that uses it into the fragment that defines it. A template may always use the prelude, language builtins, and anything it declares or imports itself.`,

  unfilledHoles: `This file contains template holes (\`#name\`), which mark gaps for code or values to be filled in later. A file with unfilled holes is a template, not a program, so it cannot be compiled or run directly.

**How to fix:** load the file with \`loadTemplate\`, fill every hole with \`fill\`, and run the completed program (for example with \`runCode(toSource(filled))\`). Use \`holesOf\` to list what still needs filling.`,

  holeNeedsTypeAnnotation: `An expression hole normally takes its type from its position — in \`const x: string = #text\`, the hole is a string. This hole sits in a position that supplies no type, so nothing constrains what may fill it.

**How to fix:** annotate the hole inline:

\`\`\`agency
node main() {
  const x = #mystery: string
  return x
}
\`\`\``,

  spliceGeneratorNotImported: `A splice called a function that is not imported from another file.

The generator has to be compiled before the file that splices it can be compiled, so it cannot live in that same file — there would be no order that works. This is the same restriction Template Haskell calls the stage restriction.

**How to fix:** move the generator into its own \`.agency\` file and import it.`,

  spliceGeneratorReachesNonAgency: `A compile-time generator, or something it imports, reaches code that is not Agency.

Splices are safe to run during compilation because dangerous operations in Agency ask permission first, and compilation has nobody to ask, so they cannot complete. That reasoning covers Agency code only. JavaScript and TypeScript ask nothing, so a generator that can reach an npm package can do anything at all, with nothing to stop it.

The rule covers everything a generator can reach, not just what it imports directly. A local \`.agency\` file that looks harmless can import an npm package one step further down.

The rule looks at files, not at what the generator calls. Running a generator loads its file, and loading a file loads every import in it and runs that import's top-level code. So a generator is refused when another function in the same file imports an npm package, even though the generator never uses it.

**How to fix:** if the generator does not need the JavaScript, move it into its own \`.agency\` file that imports only \`std::\` modules and other \`.agency\` files. If it does need a JavaScript library, set \`allowNonAgencyGenerators: true\` in your config. That switches the check off for every generator in the project, and a generator can then do whatever the libraries it loads can do.`,

  spliceRefused: `This file contains a splice, and Agency did not run the function that generates its code.

Running a \`$( ... )\` runs its generator, so checking a file you have not read would run code you have not read. \`agency tc\`, \`agency interrupts\`, \`agency mcp\`, and the \`std::agency\` functions that check code all refuse it. This does not mean the splice is wrong.

The generator was never compiled or run. Its file may still have been read, because building the symbol table crawls imports first.

**How to fix:** if a command that only checks code reported this, compile the file with \`agency compile\`, which runs its generators. Compiling reports type errors when your \`agency.json\` sets \`"typechecker": { "strict": true }\`. If \`agency compile\`, \`agency run\`, or \`agency test run\` reported this, it was told to refuse: drop \`--refuse-splices\`, or remove \`"refuseSplices": true\` from your \`agency.json\`. Sandboxed compilation (\`--agency-only\`, \`std::agency compile\`) refuses splices with no flag to drop.`,

  spliceFragmentKindMismatch: `A generator returned a piece of code that does not fit where the splice sits.

A splice at the top level of a file needs whole declarations — functions, nodes, types. A splice in expression position needs a single expression. Returning a whole program where a value belongs, or the reverse, cannot be pasted in.

**How to fix:** check what the generator builds. A code literal holding a \`def\` is a program fragment; one holding a bare value is an expression fragment.`,

  spliceGeneratorFailed: `The generator itself failed while running: it threw, exceeded its time limit, or ran out of memory.

Generators run in a separate process with a wall-clock and a memory cap, so a runaway generator becomes a compile error rather than a hung compiler.

**How to fix:** read the reported reason. A timeout usually means an unbounded loop; a thrown error is an ordinary bug in the generator, which you can test directly by calling it from a normal program.`,

  spliceNested: `A generator module contains a splice of its own.

Expanding it would mean compiling a generator in order to compile a generator, with no obvious place for that to stop.

**How to fix:** move the inner generation into a third module that neither of the other two splices.`,

  spliceReferencesOuterName: `Generated code refers to a name it did not declare and did not import — most likely a variable that happens to exist where the splice was written.

Pasting code into a file puts it next to whatever names are already there, so a generated reference to \`tmp\` would silently pick up a local \`tmp\` at the splice site. Refusing is the only way to keep a generator from depending on the accident of what its caller named things.

**How to fix:** have the generator declare or import everything it uses, or pass the value in as a splice argument.`,

  spliceUsesReservedName: `Generated code declares, reads, or calls a name that starts with two underscores.

Those names belong to the compiler and runtime: \`__ctx\`, \`__self\`, \`__matchval_1\`. The parser refuses them in code you write. A generator can build a \`Code\` value by hand, which the parser never sees, so the same rule is applied again when the code is pasted in.

**How to fix:** rename it to something that does not start with two underscores.`,

  spliceArgumentNotAvailable: `A splice passed an argument that is declared in the file being compiled.

The generator runs while that file is still being compiled, so nothing declared in it exists yet. Only values that already exist can be passed in.

**How to fix:** use a literal, a code literal, or a name imported from another module.`,

  spliceGeneratedExport: `A splice generated a declaration marked \`export\`, and generated declarations cannot be exported yet.

Other files find out what a module exports by reading its source, not by compiling it. For a generated declaration to be importable, every file that resolved an import would have to run the generator that produced it — including \`agency doc\`, \`agency pack\`, and your editor. That is a much bigger promise than compiling one file, so for now generated declarations are visible only inside the file that spliced them.

**How to fix:** drop the \`export\` from the generated declaration. If the name needs to be shared, write a hand-authored wrapper that calls it and export that.

Lifting this restriction is tracked as issue #687.`,

  spliceRedeclaresHostName: `A splice generated a declaration whose name the file already uses.

Agency does not catch this on its own. Two functions with the same name is a hard error. Two top-level constants with the same name is not, and the later one silently wins. A generator that picked the name of one of your constants would quietly replace it, and nothing would say so.

The same rule covers two splices in one file generating the same name.

**How to fix:** rename one of them. If the generator picks names from data you pass in, prefix them so they cannot collide with hand-written ones.`,

  spliceGeneratorRaises: `A generator can reach an operation that asks for permission.

Compilation installs no interrupt handlers, so an operation that stops to ask a question can never finish while a generator runs. Catching it before the generator starts means you get told which effect, and where, instead of a failure part-way through.

The effect does not have to be in the generator itself. It counts if the generator can reach it by calling, however many files away that is.

**How to fix:** move the effectful work out of the generator. Read the file at runtime and pass the contents in as a splice argument, or generate code that does the reading when the program runs rather than when it compiles.`,

  spliceGeneratorUnreadable: `A generator could not be checked for effects, so it was refused rather than run.

Working out what a generator can reach means reading source code. Four things cannot be read that way: a file that does not parse, a compile-time splice that has not expanded yet, a function received as a parameter and then called, and a function reference stored in a variable before being passed on.

An empty effect list from a reading that could not see one of those is not evidence of safety, so it fails closed. The message names which one it hit and where.

**How to fix:** fix the file that does not parse, or rewrite the reached function so the call is direct rather than through a parameter or a variable. If the generator does not need that helper at all, stop calling it — the check follows calls, so an unused helper in the same file is not a problem.`,
  decoratorShape: `A \`decorator def\` does not have the parameters a decorator needs.

A decorator's last two parameters receive the call record and the decorated body as a block, in that order: \`decorator def logged(tag: string, call, block)\`. They can have any names. Left untyped, the compiler types them \`Call\` and \`(args: object) -> any\`; a written type on the record slot must be \`Call\` or \`any\`, and the block slot must be a block type. Neither slot takes a default or is variadic. The message says which rule the def breaks. A local decorator is reported at its def; an imported one at the tag that uses it.

**How to fix:** give the decorator at least two parameters, make the last one a block, leave the record slot untyped or type it \`Call\`, and remove any default or \`...\` from those two.`,

  notADecorator: `A tag names a def that is not declared \`decorator def\`.

Only a def that says \`decorator\` can be used as a tag, whatever its parameters look like. The keyword is what tells the compiler to pass the call record and the body as a block, and to leave those two slots out of the checks a normal call gets. A plain def with a \`call\` parameter and a block parameter is still a plain def.

**How to fix:** write \`decorator def logged(tag: string, call, block)\` on the def the tag names, or remove the tag.`,

  decoratorMissingKeyword: `A plain def has a decorator's parameters and breaks the parameter-order rule in the one way a decorator is allowed to.

A parameter without a default may not follow one with a default, because arguments bind by position and an omitted argument can only be a trailing one. A decorator is the exception: its last two parameters, the call record and the block, are filled in by the compiler on every call, so they may come after a default. \`def logged(tag: string | null = null, call: Call, block: () -> any)\` has exactly that shape, which means it was almost certainly meant to be a decorator and is missing the keyword. Without the keyword it is a plain def, and a plain def with these parameters cannot be called correctly.

**How to fix:** write \`decorator def logged(tag: string | null = null, call, block)\` if it is a decorator. If it is an ordinary function, move the defaulted parameter after the others.`,

  decoratorArgType: `An argument written in a decorator tag does not fit the decorator's parameter.

A tag such as \`@budgeted(cost: "x")\` is a call to \`budgeted\` with the decorated function's body as its block, so its arguments are checked against the decorator's parameters like any call's. This is the decorator form of AG6019.

**How to fix:** pass a value of the type the decorator's parameter declares, or change the decorator's parameter type.`,

  decoratorBodyReturn: `A \`return\` in a decorated function's body does not fit the block the decorator takes.

The body of a decorated function runs as the decorator's block, so its returns are checked against the block's return type, not against the function's own. For example, a decorator declared \`decorator def budgeted(cost: number, call: Call, block: () -> string): Result<string>\` takes a body that returns \`string\`.

**How to fix:** return the type the decorator's block declares. A decorator meant for functions of any return type types its block \`() -> any\`.`,

  decoratorStackedReturn: `Two stacked decorators disagree: the inner one returns a type the outer one's block does not take.

\`@a @b def f\` nests \`b\` inside \`a\`, so what \`b\` returns is what \`a\`'s block returns. When \`b\` returns \`number\` and \`a\` takes \`() -> string\`, the two cannot be stacked in that order, whatever the body returns.

**How to fix:** swap the order of the tags, change one decorator's types, or type the outer decorator's block \`() -> any\`.`,

  decoratorReturnMismatch: `A decorator returns a type the decorated function is not declared to return.

A decorated function returns whatever its outermost decorator returns. A function declared \`: number\` under a decorator that returns \`Result<string>\` would hand its callers a \`Result<string>\`.

**How to fix:** declare the function's return type as the decorator's return type, or use a decorator that returns the function's type.`,

  decoratorDraftType: `A \`saveDraft\` in a decorated function's body saves a value the decorator's block does not return.

The body of a decorated function runs as the decorator's block, so a draft saved there is the block's value, and it is checked against the block's return type. Under a decorator declared \`decorator def budgeted(cost: number, call: Call, block: () -> string): Result<string>\`, the body saves a \`string\` draft, even though the function is declared to return \`Result<string>\`.

**How to fix:** save a value of the type the decorator's block returns.`,

  unwrapReturnTypeNotResult: `When the Result before a \`?\` is a failure, the operator returns that failure from the enclosing function. The function is declared to return a plain type, so a failure could never fit its declared type.

**How to fix:** declare the function to return a \`Result\`, or keep the Result and unwrap it with \`match\` or \`catch\` so the function decides what to return.`,

  unwrapInOpaquePosition: `The \`?\` operator becomes an early return, so the compiler moves the expression before it onto its own line as a step. It cannot do that from a pipe stage, from an argument of the call after \`try\`, or from the right side of \`??=\`, \`||=\` or \`&&=\`. On the left of \`catch\`, the early return would leave the function before \`catch\` could use its fallback.

**How to fix:** write the unwrap on its own line and use the variable.`,

  unwrapOutsideBody: `The \`?\` operator returns from the enclosing function. A module-level initializer and a parameter default run outside any function body, so there is nothing to return from.

**How to fix:** move the unwrap into a node or a def.`,

  unwrapInHandlerBody: `A handler body (\`with (intr) { ... }\`) compiles to plain code with no steps, and the \`?\` operator needs a step to return from.

**How to fix:** unwrap the Result before the \`handle\` block, or \`match\` on it inside the handler.`,

  unwrapInParallelArm: `Each arm of a \`parallel\` block hands its bindings back when it finishes, and the compiler reads them after the block. An arm cannot return early, so a \`?\` at its top level has nowhere to return to. Inside a block argument within the arm, \`?\` is fine, because it returns from that block.

**How to fix:** move the work into a def and call it from the arm, or keep the Result in the arm and match on it after the block.`,

  unwrapInAssignmentTarget: `The \`?\` operator unwraps a value you read. A write target such as \`obj?.field = 1\` would have to unwrap and then write back into a Result, which has no meaning.

**How to fix:** unwrap into a variable first, then assign to the variable's field.`,

  asyncInExpression: `\`async f()\` runs \`f\` beside the statements that follow it in the same block, and the block waits for \`f\` at the first use of its value or at its end. That needs a statement to start from and statements to run beside, so \`async\` can only begin a statement or the right-hand side of a \`let\` or \`const\`. Inside a larger expression, such as an argument or a condition, there are no following statements for it to run beside.

**How to fix:** give the call its own line.

\`\`\`agency
def summarize(text: string): string {
  return text
}

def turn(msg: string) {
  let summary = async summarize(msg)
  print("working")
  print(summary)
}
\`\`\``,

  asyncOutsideBody: `\`async\` lowers to a branch that runs beside the rest of a function or node body. A module-level initializer and a parameter default run outside any body, so there is nothing for the call to run beside.

**How to fix:** move the call into a node or a def.`,

  asyncInHandlerBody: `A handler body (\`with (intr) { ... }\`) compiles to plain code that answers an interrupt. It has no steps and cannot start branches, so \`async\` has nothing to lower to there.

**How to fix:** make the call before the \`handle\` block, or inside a def the handler calls without \`async\`.`,

  asyncInCallback: `A callback body runs as a side effect of a lifecycle hook. It cannot pause, and it cannot wait for a branch, which is what an \`async\` call needs at its join.

**How to fix:** make the call from the node or def that registers the callback.`,

  asyncAsParallelArm: `The arms of a \`parallel\` block already run beside each other. An \`async\` call written directly as an arm would have no following statements in its own arm to run beside, so the keyword means nothing there.

**How to fix:** remove \`async\`, and the call runs beside the other arms. Inside a \`seq { }\` arm, \`async\` works as it does anywhere else.`,

  asyncUnwrap: `The \`?\` operator returns a failure from the enclosing function. On an \`async\` call, that return would happen inside the branch that runs the call, where it cannot return from the function, and the failure would be lost.

**How to fix:** keep the Result and unwrap it after it is ready.

\`\`\`agency
def fetchName(): Result {
  return success("Ada")
}

def greet(): Result {
  let named = async fetchName()
  print("working")
  const name = named?
  return success(name)
}
\`\`\``,

  asyncNonCall: `\`async\` starts a call that runs beside the statements after it. A variable, a property, or a literal is not a call, so there is nothing to start.

**How to fix:** remove \`async\`, or call the function: \`async load()\` rather than \`async load\`.`,

  asyncBranchExit: `The statements after an \`async\` call, up to the first use of its value or the end of the block, run as their own branch beside the call. A \`goto\`, \`break\`, or \`continue\` inside that stretch would have to leave the block from inside the branch, which a branch cannot do. When one of them is the last statement of the stretch, at the block's top level, the compiler ends the branch just before it, so that case works. This one is nested inside an \`if\` or another statement.

**How to fix:** start the \`async\` call after the \`goto\`, \`break\`, or \`continue\`, or read the call's value before it so the branch ends there.`,

  gotoInBlock: `A \`goto\` ends the current node and starts another one. Some bodies run as their own function: a block argument such as \`map(xs) as x { ... }\`, a \`fork\` branch, a \`parallel\` arm, a \`guard\` block, a \`finalize\` block, and the handler function in \`handle { ... } with (intr) { ... }\`. A \`goto\` in one of them would only end that function, and the node around it would keep running.

**How to fix:** return a value from the block, and decide where to go after it:

\`\`\`agency
node main() {
  const results = fork(["a", "b"]) as item {
    return check(item)
  }
  if (results.includes("bad")) {
    goto review(results)
  }
  return results
}
\`\`\``,

  unwrapNonResult: `The \`?\` operator reads a \`Result\`: it gives the success value, and if the Result is a failure it returns that failure from the enclosing function. The expression before this \`?\` is not a \`Result\`, so there is nothing to unwrap. The usual causes are a function that returns a plain value, or JavaScript-style optional chaining (\`obj?.name\`), which Agency does not have.

**How to fix:** remove the \`?\` if the value is already plain. If you meant to tolerate a null, check for it with \`if\` or \`??\` instead.`,

  parameterAliasCollision: `A \`def\` parameter has an alias that is already taken by another parameter, as its name or as one of its aliases, or that repeats the parameter's own name.

An alias is a key a caller from outside the program may use for the parameter, written \`def fetch(baseUrl | url: string)\`. Every name and alias in one signature has to be distinct, otherwise a key would name two parameters.

**How to fix:** remove or rename the alias.`,

  namedArgumentIsAlias: `A named argument, or a \`.partial()\` binding, uses one of a parameter's aliases instead of its name.

An alias forgives a caller that guesses the name at runtime, usually a model calling the function as a tool. Code you write knows the name, so it uses the first one. That keeps every reference to a parameter spelled one way. In \`def fetch(baseUrl | url: string)\`, a call written as \`fetch(url: x)\` is this error.

**How to fix:** use the parameter's name, the one before the first \`|\`.`,

  raisesExceededViaDecorator: `A decorator raises an effect that the decorated function's \`raises\` clause does not list. This is the decorator form of AG3013.

A decorated function's effects are its decorators' effects plus its body's, because the decorator's code runs every time the function is called. A \`@budgeted\` decorator written over \`guard\` raises \`std::guard\`, so a function it decorates raises \`std::guard\` too.

**How to fix:** add the effect to the clause.`,

  expectedReturnMixesResult: `When an \`expected def\` returns a \`Result\`, the host returns a plain value and Agency wraps it in a success. For a return type such as \`Result<string> | null\`, a host's null could be the null or a success holding it.

**How to fix:** put the union inside the \`Result\`:

\`\`\`ts
expected def find(name: string): Result<string | null>
\`\`\``,
};
