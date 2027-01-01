---
name: "Assignability and checking"
---

# Assignability and checking

<a id="ag2001"></a>

## AG2001 — Type '&#123;actual&#125;' is not assignable to type '&#123;expected&#125;' (&#123;context&#125;).

*Default severity: error.*

Agency assigns each value a type and checks that it fits where you use it. This is the assignability error with the surrounding context named (a return, an argument, a field) — the value's type does not fit that slot.

**How to fix:** change one side so they line up — convert the value, widen the declared type, or fix the expression that produced the wrong type. If the value can legitimately be several types, declare the slot as a union.

<a id="ag2002"></a>

## AG2002 — Type '&#123;actual&#125;' is not assignable to type 'boolean' (condition).

*Default severity: error.*

The condition of an `if` or `while` must be a boolean. Agency does not treat non-boolean values as truthy or falsy, so a number or string here is an error rather than a silent coercion.

**How to fix:** compare explicitly — e.g. `count > 0` instead of `count`, or `name != ""` instead of `name`.

<a id="ag2003"></a>

## AG2003 — Unknown property '&#123;key&#125;' on type '&#123;expected&#125;' (&#123;context&#125;).

*Default severity: error.*

An object literal (or similar structured value) included a key that the target type does not declare. The checker knows the exact shape the context expects and rejects keys outside it.

**How to fix:** remove the stray key, fix a typo in the key name, or add the field to the target type if it belongs there.

<a id="ag2004"></a>

## AG2004 — Variable '&#123;name&#125;' has no type annotation (strict mode).

*Default severity: error.*

In strict mode every variable needs a type annotation; this one has none and its type could not be inferred with certainty. Strict mode trades a little verbosity for catching type mistakes early.

**How to fix:** add an annotation, e.g. `let total: number = …`, or turn strict mode off if you do not want this requirement.

<a id="ag2005"></a>

## AG2005 — Type '&#123;actual&#125;' is not assignable to type '&#123;expected&#125;'.

*Default severity: error.*

Agency assigns each value a type and checks that the value you store, return, or pass matches the type the destination expects. This error fires when they disagree — for example putting a `string` where a `number` is required.

**How to fix:** change one side so they line up — convert the value, widen the declared type, or fix the expression that produced the wrong type. If the value can legitimately be one of several types, declare the destination as a union.

```agency
def half(n: number): number {
  return n / 2
}

node main() {
  const count: number = 3
  half(count)
}
```

<a id="ag2006"></a>

## AG2006 — For-loop iterable must be an array or Record, got '&#123;actual&#125;'.

*Default severity: error.*

A `for (x in xs)` loop iterates an array or a Record; the value after `in` here is neither. The checker needs a container it knows how to walk.

**How to fix:** iterate an array or Record, or convert the value into one before the loop.

```agency
node main() {
  const names = ["ada", "grace"]
  for (name in names) {
    print(name)
  }
}
```

<a id="ag2007"></a>

## AG2007 — &#123;kind&#125; '&#123;name&#125;' has validated parameters but its return type is not a Result type. Validated parameters can short-circuit with a failure, so the return type must be 'Result&lt;...&gt;'.

*Default severity: error.*

A parameter marked with `!` validation can short-circuit the call with a failure when the data does not pass. A function that can fail must advertise it in its return type, so its return type must be a `Result`.

**How to fix:** change the return type to `Result<...>`, or remove the `!` validation from the parameters if the call cannot fail.

<a id="ag2008"></a>

## AG2008 — Property '&#123;field&#125;' is not available on every member of '&#123;union&#125;'; narrow the value (e.g. with a guard) before accessing it.

*Default severity: error.*

The value has a union type, and the field you accessed exists on some members of the union but not all. Reading it directly would be unsafe on the members that lack it.

**How to fix:** narrow the value first — for example with a guard that establishes which member you have — then access the field inside that narrowed branch.

<a id="ag2009"></a>

## AG2009 — '.&#123;field&#125;' is only available on a &#123;branch&#125; Result; guard with 'if (isSuccess(r))' / 'if (isFailure(r))', use 'r catch …', or 'match (r) &#123; … &#125;'.

*Default severity: error.*

A `Result` is either a success or a failure, and the field you accessed only exists on one of those branches. Reading it without first checking which branch you have would be unsafe.

**How to fix:** guard with `if (isSuccess(r))` or `if (isFailure(r))`, use `r catch …`, or handle both arms with `match`.

```agency
node main() {
  const r = compute()
  if (isSuccess(r)) {
    print(r.value)
  }
}
```

<a id="ag2010"></a>

## AG2010 — Cannot &#123;op&#125; values of different dimensions (&#123;leftDim&#125; and &#123;rightDim&#125;): '&#123;left&#125;' and '&#123;right&#125;'.

*Default severity: error.*

Agency tracks physical dimensions (like duration versus size) on some values and refuses arithmetic that mixes incompatible ones, the way you cannot add seconds to bytes. This caught an operation on two different dimensions.

**How to fix:** operate on values of the same dimension, or convert one so both agree before combining them.

<a id="ag2011"></a>

## AG2011 — Property '&#123;property&#125;' does not exist on type '&#123;type&#125;'.

*Default severity: error.*

The property you accessed is not declared on the value's type. The checker knows the type's shape and only allows the fields it declares.

**How to fix:** fix a typo in the property name, access a field the type actually has, or add the field to the type if it belongs there.

<a id="ag2012"></a>

## AG2012 — Not all code paths return a value in '&#123;fn&#125;'.

*Default severity: error.*

The function declares a return type, so every path through its body must produce a value — but at least one path (often a missing `else`, or a fall-through past a loop) reaches the end without returning.

**How to fix:** add a `return` on the path that is missing one, or a final `return` that covers the fall-through.

<a id="ag2013"></a>

## AG2013 — The first argument to failure() is the message shown to a person or a model, so it must be a string. Got '&#123;actual&#125;'.

*Default severity: error.*

Every failure carries a string message, because anything that shows a failure to a person or to a model prints that message. The first argument to `failure()` is that message.

**How to fix:** pass a sentence, and put any structured detail in the second argument.

```agency
def parseConfig(path: string): Result {
  return failure("Bad syntax in the config file", { line: 4 })
}
```

<a id="ag2014"></a>

## AG2014 — The second argument to failure() is its structured data, so it must be an object. Got '&#123;actual&#125;'.

*Default severity: error.*

A failure's second argument is its structured data, which callers read as `.data.someField`. That only makes sense for an object.

**How to fix:** wrap the value in an object, or fold it into the message.

```agency
def parseConfig(path: string): Result {
  return failure("Bad syntax in the config file", { line: 4 })
}
```

<a id="ag2015"></a>

## AG2015 — This function declares '&#123;expected&#125;' as its failure data, so failure() needs a second argument. To allow a failure with no data, declare the return type as 'Result&lt;&#123;success&#125;, &#123;expected&#125; | null&gt;'.

*Default severity: error.*

The function's return type names a data type, so every failure it returns has to supply that data. Otherwise the type says the data is there when it is not, and a caller reading a field off it gets null with nothing to explain why.

**How to fix:** pass the data as a second argument, or add `| null` to the data type to allow a failure without it.

```agency
type ParseFailure = { line: number }

def loadConfig(path: string): Result<string, ParseFailure | null> {
  if (path == "") {
    return failure("No config file was named")
  }
  return failure("Bad syntax in the config file", { line: 4 })
}
```

<a id="ag2016"></a>

## AG2016 — A Result's second type parameter is its failure data, and failure data must be an object. Got '&#123;actual&#125;' (&#123;context&#125;). A failure's message is always a string and is not named in the type.

*Default severity: error.*

A `Result`'s second type parameter is the failure's structured data, which callers read as `.data.someField`. That only makes sense for an object. The failure's message is always a string and is never named in the type, so `Result<T, string>` says "fails with string data", which no `failure()` call can produce.

**How to fix:** drop the second parameter if the failure carries no data, or name an object type.

```agency
def half(x: number): Result<number> {
  if (x % 2 != 0) {
    return failure("Number must be even to be halved")
  }
  return success(x / 2)
}
```

<a id="ag2017"></a>

## AG2017 — failure() cannot take a splat. Codegen appends the checkpoint and function name to every failure() call by position, and a splat of unknown width would displace them. Pass the message and data directly.

*Default severity: error.*

Every `failure()` call inside a function gets a third argument appended by the compiler, carrying the checkpoint, the function name, and the call's arguments. That argument is positional. A splat expands to a number of arguments the compiler cannot know, so it would push the appended one out of its slot and the failure would lose the state it needs to resume.

**How to fix:** pass the message and the data directly.

```agency
def lookup(id: string): Result {
  return failure("no record for that id", { id: id })
}
```

<a id="ag2018"></a>

## AG2018 — The body of '&#123;target&#125;' returns '&#123;actual&#125;', but decorator '&#123;name&#125;' takes a block returning '&#123;expected&#125;'.

*Default severity: error.*

A `return` in a decorated function's body does not fit the block the decorator takes.

The body of a decorated function runs as the decorator's block, so its returns are checked against the block's return type, not against the function's own. For example, a decorator declared `decorator def budgeted(cost: number, call: Call, block: () -> string): Result<string>` takes a body that returns `string`.

**How to fix:** return the type the decorator's block declares. A decorator meant for functions of any return type types its block `() -> any`.

<a id="ag2019"></a>

## AG2019 — Decorator '&#123;inner&#125;' returns '&#123;actual&#125;', but decorator '&#123;name&#125;' above it on '&#123;target&#125;' takes a block returning '&#123;expected&#125;'.

*Default severity: error.*

Two stacked decorators disagree: the inner one returns a type the outer one's block does not take.

`@a @b def f` nests `b` inside `a`, so what `b` returns is what `a`'s block returns. When `b` returns `number` and `a` takes `() -> string`, the two cannot be stacked in that order, whatever the body returns.

**How to fix:** swap the order of the tags, change one decorator's types, or type the outer decorator's block `() -> any`.

<a id="ag2020"></a>

## AG2020 — '&#123;target&#125;' is declared to return '&#123;declared&#125;', but decorator '&#123;name&#125;' returns '&#123;actual&#125;'.

*Default severity: error.*

A decorator returns a type the decorated function is not declared to return.

A decorated function returns whatever its outermost decorator returns. A function declared `: number` under a decorator that returns `Result<string>` would hand its callers a `Result<string>`.

**How to fix:** declare the function's return type as the decorator's return type, or use a decorator that returns the function's type.

<a id="ag2021"></a>

## AG2021 — The body of '&#123;target&#125;' saves a draft of type '&#123;actual&#125;', but decorator '&#123;name&#125;' takes a block returning '&#123;expected&#125;'.

*Default severity: error.*

A `saveDraft` in a decorated function's body saves a value the decorator's block does not return.

The body of a decorated function runs as the decorator's block, so a draft saved there is the block's value, and it is checked against the block's return type. Under a decorator declared `decorator def budgeted(cost: number, call: Call, block: () -> string): Result<string>`, the body saves a `string` draft, even though the function is declared to return `Result<string>`.

**How to fix:** save a value of the type the decorator's block returns.

<a id="ag2022"></a>

## AG2022 — Parameter '&#123;param&#125;' of '&#123;fn&#125;' has alias '&#123;alias&#125;', which is already the name or an alias of parameter '&#123;other&#125;'.

*Default severity: error.*

A `def` parameter has an alias that is already taken by another parameter, as its name or as one of its aliases, or that repeats the parameter's own name.

An alias is a key a caller from outside the program may use for the parameter, written `def fetch(baseUrl | url: string)`. Every name and alias in one signature has to be distinct, otherwise a key would name two parameters.

**How to fix:** remove or rename the alias.

<a id="ag2023"></a>

## AG2023 — `&#123;expr&#125;?` needs a `Result`, and `&#123;expr&#125;` is a `&#123;type&#125;`. Only a `Result` can be unwrapped with `?`.

*Default severity: error.*

The `?` operator reads a `Result`: it gives the success value, and if the Result is a failure it returns that failure from the enclosing function. The expression before this `?` is not a `Result`, so there is nothing to unwrap. The usual causes are a function that returns a plain value, or JavaScript-style optional chaining (`obj?.name`), which Agency does not have.

**How to fix:** remove the `?` if the value is already plain. If you meant to tolerate a null, check for it with `if` or `??` instead.

<a id="ag2024"></a>

## AG2024 — `&#123;expr&#125;?` returns a failure from `&#123;name&#125;` when the Result fails, but `&#123;name&#125;` is declared to return `&#123;type&#125;`. Declare it as `Result&lt;&#123;type&#125;&gt;`, or unwrap with `match` or `catch` instead.

*Default severity: error.*

When the Result before a `?` is a failure, the operator returns that failure from the enclosing function. The function is declared to return a plain type, so a failure could never fit its declared type.

**How to fix:** declare the function to return a `Result`, or keep the Result and unwrap it with `match` or `catch` so the function decides what to return.

<a id="ag2025"></a>

## AG2025 — The expected function '&#123;name&#125;' returns a union with a `Result` in it, so Agency cannot tell whether to wrap what the host returns in a success. Put the union inside the `Result`.

*Default severity: error.*

When an `expected def` returns a `Result`, the host returns a plain value and Agency wraps it in a success. For a return type such as `Result<string> | null`, a host's null could be the null or a success holding it.

**How to fix:** put the union inside the `Result`:

```ts
expected def find(name: string): Result<string | null>
```

<a id="ag2026"></a>

## AG2026 — `try llm(...)` always returns text, so it does not fit '&#123;expected&#125;'. Put the `llm()` call in a function that returns '&#123;success&#125;', and use `try` on that function.

*Default severity: error.*

An `llm()` call takes its output type from the place its value goes, such as a declared variable or a function's return type. `try` stands between the call and that place, so `try llm(...)` asks the model for text and gives a `Result<string>`, whatever type you declare.

**How to fix:** put the `llm()` call in a function that returns the type you want, and use `try` on that function.

```agency
type Count = { n: number }

def countToThree(): Count {
  return llm("Count to three.")
}

node main() {
  const result: Result<Count> = try countToThree()
}
```

<a id="ag2027"></a>

## AG2027 — The secret '&#123;name&#125;' must be the result of a call to a function, as in `secret &#123;name&#125; = env("API_KEY")`.

*Default severity: error.*

A `secret` declaration gives the function that reads the secret and the arguments to call it with. Agency saves the arguments in every checkpoint and calls the function again when the program resumes, so the secret's value is never saved. A literal, a variable, or a method call gives it nothing to call again.

```agency
secret KEY = "sk-live-123"        // AG2027
secret KEY = config.read()        // AG2027
```

**How to fix:** write a function that returns the secret, and call it.

```agency
secret KEY = env("API_KEY") with approve
```

<a id="ag2028"></a>

## AG2028 — The secret '&#123;name&#125;' passes the secret '&#123;passed&#125;' to its function. A secret's arguments are saved in every checkpoint as plain text, so a secret cannot be one of them. Read '&#123;passed&#125;' inside the function instead.

*Default severity: error.*

The arguments of a secret's function are saved in every checkpoint as plain text, so that a resume can call the function again. A secret passed as an argument would be saved with them.

```agency
secret ACCOUNT = env("ACCOUNT") with approve
secret KEY = readKey(ACCOUNT) with approve      // AG2028
```

**How to fix:** read the first secret inside the function.

```agency
def readAccountKey(): string | null {
  return readKey(ACCOUNT)
}

secret KEY = readAccountKey() with approve
```

This check is part of the type checker. With the type checker off, the run stops at the declaration when the argument is equal to a secret's value.
