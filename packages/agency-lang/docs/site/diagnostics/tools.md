---
name: "Calls, tools, and LLM usage"
---

# Calls, tools, and LLM usage

<a id="ag6001"></a>

## AG6001 — 'regex' cannot appear in an llm() structured-output type (&#123;context&#125;); LLMs can't return regex values through JSON.

*Default severity: error.*

An `llm()` call returns its result as structured JSON, and a `regex` value has no JSON representation the model can produce — so `regex` may not appear anywhere in an `llm()` output type.

**How to fix:** return the matched text as a `string` (or another JSON-friendly type) and build the regex yourself afterward.

<a id="ag6002"></a>

## AG6002 — Cannot interpolate parameter '&#123;param&#125;' in doc string — parameter values are not known when the tool description is sent to the LLM.

*Default severity: error.*

A function's doc string becomes the tool description sent to the LLM, and that description is fixed before any call happens — so a parameter's runtime value is not available to interpolate into it.

**How to fix:** reword the doc string so it does not depend on the call. The model already sees each parameter's name, type, and `@param` text. To give a tool a different description at run time, use `.describe(...)`.

<a id="ag6003"></a>

## AG6003 — .partial() requires named arguments, e.g. fn.partial(a: 5).

*Default severity: error.*

`.partial()` binds arguments by name so it is unambiguous which parameters you are fixing. It does not accept positional arguments.

**How to fix:** name the arguments, e.g. `fn.partial(a: 5)`.

<a id="ag6004"></a>

## AG6004 — Unknown parameter '&#123;name&#125;' in .partial() call. '&#123;fn&#125;' has parameters: &#123;params&#125;.

*Default severity: error.*

A `.partial()` call named a parameter that the function does not have. Binding an unknown parameter has no meaning.

**How to fix:** bind one of the function's real parameters (the message lists them), or fix a typo.

<a id="ag6005"></a>

## AG6005 — Argument type '&#123;actual&#125;' is not assignable to parameter type '&#123;expected&#125;' in .partial() call to '&#123;fn&#125;'.

*Default severity: error.*

An argument passed to `.partial()` has a type that does not match the parameter it binds. A partially-applied argument must still satisfy the parameter's type.

**How to fix:** pass a value of the parameter's declared type.

<a id="ag6006"></a>

## AG6006 — Named arguments are not supported on built-in method '.&#123;method&#125;()'.

*Default severity: error.*

Built-in methods take their arguments positionally; named arguments are only supported on Agency-defined functions. This call used names on a built-in method.

**How to fix:** pass the arguments positionally.

<a id="ag6007"></a>

## AG6007 — Method '.&#123;method&#125;()' expects &#123;expected&#125; argument(s), got &#123;count&#125;.

*Default severity: error.*

A built-in method was called with the wrong number of arguments; this method takes an exact count.

**How to fix:** pass exactly the number of arguments the message names.

<a id="ag6008"></a>

## AG6008 — Method '.&#123;method&#125;()' expects at least &#123;min&#125; argument(s), got &#123;count&#125;.

*Default severity: error.*

A built-in method was called with too few arguments; it requires at least a minimum number.

**How to fix:** supply at least the number of arguments the message names.

<a id="ag6009"></a>

## AG6009 — Method '.&#123;method&#125;()' expects &#123;min&#125;–&#123;max&#125; argument(s), got &#123;count&#125;.

*Default severity: error.*

A built-in method accepts a range of argument counts, and this call fell outside it.

**How to fix:** pass a number of arguments within the range the message names.

<a id="ag6010"></a>

## AG6010 — Argument type '&#123;actual&#125;' is not assignable to parameter type '&#123;expected&#125;' in call to '.&#123;method&#125;()'.

*Default severity: error.*

An argument to a built-in method has a type that does not match the parameter it fills.

**How to fix:** pass a value of the expected type.

<a id="ag6011"></a>

## AG6011 — Named arguments can only be used with Agency-defined functions, not '&#123;fn&#125;'.

*Default severity: error.*

Named arguments work only with functions defined in Agency. The target here is not one of those (for example a built-in or an imported host function), so its arguments must be positional.

**How to fix:** pass the arguments positionally.

<a id="ag6012"></a>

## AG6012 — '&#123;fn&#125;' does not accept the named argument '&#123;name&#125;'. Allowed: &#123;allowed&#125;.

*Default severity: error.*

A named argument was supplied that the function does not declare. The checker knows the function's parameter names and rejects names outside that set.

**How to fix:** use one of the function's declared parameter names (the message lists the allowed ones), or fix a typo.

<a id="ag6013"></a>

## AG6013 — Duplicate named argument '&#123;name&#125;' in call to '&#123;fn&#125;'.

*Default severity: error.*

The same named argument was supplied twice in one call. Each parameter can be bound at most once.

**How to fix:** remove the duplicate.

<a id="ag6014"></a>

## AG6014 — Named argument '&#123;name&#125;' on '&#123;fn&#125;' expects type '&#123;expected&#125;', got '&#123;actual&#125;'.

*Default severity: error.*

A named argument's value has a type that does not match the parameter's declared type.

**How to fix:** pass a value of the expected type for that parameter.

<a id="ag6015"></a>

## AG6015 — '&#123;fn&#125;' does not accept a block argument.

*Default severity: error.*

A block argument (a trailing `{ ... }`) was passed to a function that does not declare a block parameter.

**How to fix:** remove the block, or call a function that takes one.

<a id="ag6016"></a>

## AG6016 — Expected &#123;expected&#125; argument(s) for '&#123;fn&#125;', but got &#123;count&#125;.

*Default severity: error.*

A function was called with the wrong number of positional arguments; it takes an exact count.

**How to fix:** pass exactly the number of arguments the message names.

<a id="ag6017"></a>

## AG6017 — Expected at least &#123;min&#125; argument(s) for '&#123;fn&#125;', but got &#123;count&#125;.

*Default severity: error.*

A function was called with too few positional arguments; it requires at least a minimum number.

**How to fix:** supply at least the number of arguments the message names.

<a id="ag6018"></a>

## AG6018 — Expected &#123;min&#125;-&#123;max&#125; argument(s) for '&#123;fn&#125;', but got &#123;count&#125;.

*Default severity: error.*

A function accepts a range of argument counts (some parameters have defaults or are variadic), and this call fell outside that range.

**How to fix:** pass a number of arguments within the range the message names.

<a id="ag6019"></a>

## AG6019 — Argument type '&#123;actual&#125;' is not assignable to parameter type '&#123;expected&#125;' in call to '&#123;fn&#125;'.

*Default severity: error.*

A positional argument's type does not match the parameter it fills. Each argument must be assignable to its parameter's type.

**How to fix:** pass a value of the expected type, or adjust the parameter's type if the call is correct.

<a id="ag6020"></a>

## AG6020 — Splat argument must be an array, got '&#123;actual&#125;' in call to '&#123;fn&#125;'.

*Default severity: error.*

A splat argument (`...xs`) spreads an array's elements into positional arguments, so the splatted value must be an array. This value is not.

**How to fix:** splat an array, or convert the value into one first.

<a id="ag6021"></a>

## AG6021 — Splat element type '&#123;actual&#125;' is not assignable to parameter type '&#123;expected&#125;' in call to '&#123;fn&#125;'.

*Default severity: error.*

The array being splatted has an element type that does not match the parameters the elements would fill.

**How to fix:** splat an array whose element type matches the target parameters.

<a id="ag6022"></a>

## AG6022 — Type '&#123;actual&#125;' is not assignable to pipe slot of type '&#123;expected&#125;'.

*Default severity: error.*

A pipe feeds its left-hand value into a slot on the right, and that value's type does not match the slot's type.

**How to fix:** pipe a value of the slot's type, or transform it before the pipe.

<a id="ag6023"></a>

## AG6023 — Splat argument cannot follow a named argument in call to '&#123;fn&#125;'.

*Default severity: error.*

A splat argument cannot come after a named argument in a call. The splat fills positional slots, and those are resolved before names.

**How to fix:** move the splat ahead of any named arguments.

<a id="ag6024"></a>

## AG6024 — Positional argument cannot follow a named argument in call to '&#123;fn&#125;'.

*Default severity: error.*

Once a call uses a named argument, every following argument must also be named — a positional argument cannot come after a named one.

**How to fix:** move positional arguments before the named ones, or name them too.

<a id="ag6025"></a>

## AG6025 — Unknown named argument '&#123;name&#125;' in call to '&#123;fn&#125;'. &#123;valid&#125;

*Default severity: error.*

A named argument in this call does not correspond to any parameter of the function. The message lists the names the call may use.

**How to fix:** use one of the listed parameter names, or fix a typo.

<a id="ag6026"></a>

## AG6026 — Named argument '&#123;name&#125;' conflicts with positional argument at position &#123;position&#125; in call to '&#123;fn&#125;'.

*Default severity: error.*

A parameter was filled both positionally and by name in the same call, so it is bound twice.

**How to fix:** supply the argument once — either positionally or by name, not both.

<a id="ag6027"></a>

## AG6027 — Positional argument cannot feed variadic parameter '&#123;param&#125;' when it is also bound by name in call to '&#123;fn&#125;'.

*Default severity: error.*

A positional argument would feed a variadic parameter that is also being bound by name in the same call. The parameter cannot collect positionals and take a named value at once.

**How to fix:** bind the variadic parameter one way — either by name or with positional arguments.

<a id="ag6028"></a>

## AG6028 — Tool '&#123;tool&#125;' has a required function-typed parameter '&#123;param&#125;' that is unbound. Bind it with .partial(&#123;param&#125;: &lt;value&gt;) before passing it as a tool.

*Default severity: error.*

A function passed as a tool has a required function-typed parameter that is still unbound. The LLM cannot supply a function value, so a required function parameter must be fixed before the function becomes a tool.

**How to fix:** bind it first with `.partial(...)` — e.g. `fn.partial(callback: myImpl)` — then pass the result as the tool.

<a id="ag6029"></a>

## AG6029 — Tool '&#123;tool&#125;' has a required function-typed parameter '&#123;param&#125;' that is unbound (its type is &#123;type&#125;). Bind it with .partial(&#123;param&#125;: &lt;value&gt;) before passing it as a tool.

*Default severity: error.*

This is the same problem as an unbound required function-typed tool parameter, with the parameter's function type shown. The LLM cannot provide a function value, so the parameter must be bound before the function is used as a tool.

**How to fix:** bind it with `.partial(...)` before passing the function as a tool.

<a id="ag6030"></a>

## AG6030 — Tool '&#123;tool&#125;' will be exposed to the LLM without optional function-typed parameter(s): &#123;params&#125;. The function body must be prepared to run with the declared default for each.

*Default severity: warning.*

A function passed as a tool has optional function-typed parameters that the LLM cannot fill, so they are dropped and the tool runs with each parameter's declared default. This is a warning, not an error, because a default exists — but the body must be prepared to run without those functions.

**How to fix:** confirm the defaults are correct for the tool use, or bind the parameters explicitly with `.partial(...)` if you need specific implementations.

<a id="ag6031"></a>

## AG6031 — saveDraft() cannot be called at module top level — there is no enclosing function, node, or block scope to save a draft for.

*Default severity: error.*

`saveDraft(v)` records a best-so-far value for the scope that calls it, so an enclosing `guard(...)` can return that value if it trips. At module top level there is no enclosing scope: nothing could ever read the draft, and the runtime rejects the call for the same reason.

**How to fix:** move the `saveDraft` call inside the function, node, or `guard` block whose result it is a draft of.

<a id="ag6032"></a>

## AG6032 — A scope can declare at most one finalize block. Combine the logic into one block.

*Default severity: error.*

When a scope is stopped, one finalize computes its partial result. A second finalize block would leave the result ambiguous.

**How to fix:** combine the logic into one finalize block. Branch inside it if you need to.

<a id="ag6033"></a>

## AG6033 — A finalize block cannot go inside &#123;construct&#125;. Declare it at the top level of the function or block body. A finalize is always active, so nesting it in control flow has no meaning.

*Default severity: error.*

A finalize is a declaration, not a statement. If the scope has one, it is always active. Nesting it inside an `if`, a loop, or a match arm would arm it conditionally, and the language would then need to track whether it was armed. The language avoids that bookkeeping.

**How to fix:** move the finalize to the top level of the function or block body. Put it last, by convention. Branch inside the finalize instead.

<a id="ag6034"></a>

## AG6034 — saveDraft() has no effect inside a finalize block. The value the finalize returns is already the partial result. Return the value instead.

*Default severity: error.*

Inside a finalize, you are computing the scope's partial result right now. The value the finalize returns is that result. Saving a draft there does nothing.

**How to fix:** `return` the value from the finalize instead of calling `saveDraft`.

<a id="ag6035"></a>

## AG6035 — A finalize block cannot go in a node body. Nothing above a node consumes a partial result yet. Put the finalize in a function or a guard block instead.

*Default severity: error.*

An enclosing `guard` consumes salvaged partial results, and a guard cannot span nodes. Above a node there is only the graph engine, and the graph engine does not consume partials. A finalize declared directly in a node body would compute a value nobody reads.

**How to fix:** put the finalize inside the function or `guard` block that does the guarded work.

<a id="ag6036"></a>

## AG6036 — This scope has a finalize block, so a return expression cannot bury a call inside a bigger expression. If the call were stopped, the expression would consume its partial result before the finalize could run. Assign the call to a local first, then return the local.

*Default severity: error.*

Suppose a guard stops a call that sits inside a return expression. The surrounding expression consumes the stopped call's result before any check can run: the result gets concatenated, wrapped in an array, and so on. The finalize would be skipped and the function would return garbage.

A direct `return f(x)` is safe, because the compiler intercepts it. Method and index calls do not count as direct: `return obj.method()` and `return arr[i]()` need the same fix as any other complex return. Nothing more complex than a single direct call can be intercepted without changing evaluation order.

**How to fix:** assign the call to a local first, then return the local:

```agency
def f(): string {
  const part = verify()
  return "combined: " + part

  finalize {
    return "partial: " + part
  }
}
```

<a id="ag6037"></a>

## AG6037 — finalize binder '&#123;name&#125;' collides with a variable that already exists in this scope. Pick a fresh name. The finalize body reads the scope's locals directly, so a colliding binder would silently shadow the local.

*Default severity: error.*

A finalize body runs in the same variable scope as the function or block it belongs to. The `as` binder adds one extra name: the scope's saved draft. If that name already belongs to a parameter or local, references inside the finalize could not tell the two apart, and the draft would silently win or lose depending on compilation details.

**How to fix:** rename the binder. Any name not already used in the scope works: `finalize as draft { ... }`.

<a id="ag6038"></a>

## AG6038 — finalize yields a single value — the scope's saved draft. Use one binder: finalize as &#123;name&#125; &#123; ... &#125;.

*Default severity: error.*

The `as` clause on a finalize binds what the abort yields to the block, and the abort yields exactly one thing: the scope's saved draft (or null when nothing was saved). There is no second value to bind, so a parameter list has no meaning here. The shared block-argument grammar is why the parser accepts the list at all.

**How to fix:** keep one binder: `finalize as draft { ... }`. Everything else the finalize needs is already in scope as ordinary locals.

<a id="ag6039"></a>

## AG6039 — Parameter '&#123;name&#125;' on '&#123;fn&#125;' has no default but comes after a defaulted parameter. Put defaulted parameters last, so an omitted argument is always a trailing one.

*Default severity: error.*

Arguments bind to parameters left to right, so a call can only ever leave off the LAST arguments. If a parameter without a default comes after one with a default, an omitted argument would fill the defaulted parameter and silently leave the required one empty — for example `node t(a: string = "x", b: string)` called as `goto t("only")` would set `a` and leave `b` undefined.

**How to fix:** move parameters with defaults to the end of the parameter list.

<a id="ag6040"></a>

## AG6040 — '&#123;expr&#125;' is passed as a tool, but it is a value of type '&#123;actual&#125;', not a function.&#123;shadowHint&#125;

*Default severity: error.*

An entry in an `llm()` call's `tools` list is a plain value such as a string or a number. Only functions can be tools, and the call would fail when it runs.

The usual cause is a local variable with the same name as an imported function. In `const summary: string = llm("...", tools: [summary])`, the name `summary` inside the list means the new local, not the import.

**How to fix:** rename the local variable, or import the function under another name with `import { summary as summaryTool }`.

<a id="ag6041"></a>

## AG6041 — Decorator '&#123;name&#125;' on '&#123;target&#125;' expects '&#123;param&#125;: &#123;expected&#125;', got '&#123;actual&#125;'.

*Default severity: error.*

An argument written in a decorator tag does not fit the decorator's parameter.

A tag such as `@budgeted(cost: "x")` is a call to `budgeted` with the decorated function's body as its block, so its arguments are checked against the decorator's parameters like any call's. This is the decorator form of AG6019.

**How to fix:** pass a value of the type the decorator's parameter declares, or change the decorator's parameter type.

<a id="ag6042"></a>

## AG6042 — '&#123;name&#125;' is an alias of parameter '&#123;param&#125;' of '&#123;fn&#125;'. In Agency code, use '&#123;param&#125;'.

*Default severity: error.*

A named argument, or a `.partial()` binding, uses one of a parameter's aliases instead of its name.

An alias forgives a caller that guesses the name at runtime, usually a model calling the function as a tool. Code you write knows the name, so it uses the first one. That keeps every reference to a parameter spelled one way. In `def fetch(baseUrl | url: string)`, a call written as `fetch(url: x)` is this error.

**How to fix:** use the parameter's name, the one before the first `|`.

<a id="ag6043"></a>

## AG6043 — '&#123;name&#125;' is declared as a decorator, but &#123;problem&#125;

*Default severity: error.*

A `decorator def` does not have the parameters a decorator needs.

A decorator's last two parameters receive the call record and the decorated body as a block, in that order: `decorator def logged(tag: string, call, block)`. They can have any names. Left untyped, the compiler types them `Call` and `(args: object) -> any`; a written type on the record slot must be `Call` or `any`, and the block slot must be a block type. Neither slot takes a default or is variadic. The message says which rule the def breaks. A local decorator is reported at its def; an imported one at the tag that uses it.

**How to fix:** give the decorator at least two parameters, make the last one a block, leave the record slot untyped or type it `Call`, and remove any default or `...` from those two.

<a id="ag6044"></a>

## AG6044 — '&#123;name&#125;' is not a decorator, so '@&#123;name&#125;' cannot go on '&#123;target&#125;'. Declare it as `decorator def &#123;name&#125;(...)`.

*Default severity: error.*

A tag names a def that is not declared `decorator def`.

Only a def that says `decorator` can be used as a tag, whatever its parameters look like. The keyword is what tells the compiler to pass the call record and the body as a block, and to leave those two slots out of the checks a normal call gets. A plain def with a `call` parameter and a block parameter is still a plain def.

**How to fix:** write `decorator def logged(tag: string, call, block)` on the def the tag names, or remove the tag.

<a id="ag6045"></a>

## AG6045 — '&#123;name&#125;' has a decorator's parameters but is not declared as one: a parameter with a default comes before its last two, which only the call record and the block may follow. Declare it as `decorator def &#123;name&#125;(...)`, or put the defaulted parameter last.

*Default severity: error.*

A plain def has a decorator's parameters and breaks the parameter-order rule in the one way a decorator is allowed to.

A parameter without a default may not follow one with a default, because arguments bind by position and an omitted argument can only be a trailing one. A decorator is the exception: its last two parameters, the call record and the block, are filled in by the compiler on every call, so they may come after a default. `def logged(tag: string | null = null, call: Call, block: () -> any)` has exactly that shape, which means it was almost certainly meant to be a decorator and is missing the keyword. Without the keyword it is a plain def, and a plain def with these parameters cannot be called correctly.

**How to fix:** write `decorator def logged(tag: string | null = null, call, block)` if it is a decorator. If it is an ordinary function, move the defaulted parameter after the others.

<a id="ag6046"></a>

## AG6046 — This `return` leaves the enclosing function. It does not set '&#123;variable&#125;', which holds the thread block's list of messages. To keep a value from the block, assign it to a variable declared before the block.

*Default severity: warning.*

The value of a `thread` or `subthread` block is the list of messages the block exchanged. A `return` inside the block does not change that. It returns from the enclosing function or node, as a `return` in an `if` body does. So in

```
const reply = thread {
  return llm("Say hello.")
}
```

`reply` is never assigned, and the function ends with the model's reply as its own return value. This differs from a `guard` block, where `return` does give the block its value.

**How to fix:** declare a variable before the block and assign it inside:

```
let reply = ""
thread {
  reply = llm("Say hello.")
}
```

<a id="ag6047"></a>

## AG6047 — Cannot interpolate '&#123;expr&#125;' in a doc string. A doc string can only interpolate the name of a constant declared in this file: a `const` or `static const` set to a string, number, or boolean. For any other value, build the description when the program runs, with `.describe(...)`.

*Default severity: error.*

A function's doc string becomes the tool description sent to the LLM. That text is fixed when the file is compiled, so the compiler has to know the value. It knows a constant declared in the same file and set to a string, number, or boolean:

```agency
const toolVersion = "2.0"

def greet(name: string): string {
  """
  Greets someone. Version ${toolVersion}.
  """
  return "hello ${name}"
}
```

A function call, a `let`, an imported name, a calculation such as `max * 2`, a field such as `config.version`, and a duration or amount such as `30s` or `$5` are all refused. So is a name the top level sets twice, such as `const v = "a"` followed by `let v = "b"`.

A node's doc string follows the same rule. It is not sent to the LLM, so the type checker reports the error and the file still compiles.

**How to fix:** declare a `const` with the value written out. If the value is only known when the program runs, build the description there with `.describe(...)`, and pass the new tool to the model:

```agency
let userName = "Ada"

def greet(name: string): string {
  """
  Greets someone.
  """
  return "hello ${name}"
}

node main() {
  const greetTool = greet.describe("Greets someone on behalf of ${userName}.")
  return llm("Greet Grace", tools: [greetTool])
}
```
