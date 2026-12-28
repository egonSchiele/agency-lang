---
name: "Names, scope, and reserved words"
---

# Names, scope, and reserved words

<a id="ag4001"></a>

## AG4001 — '&#123;name&#125;' shadows an imported function.

*Default severity: warning.*

A local name here has the same name as a function you imported, so the local shadows the import within this scope. That is legal but often unintended, so it is flagged as a warning.

**How to fix:** rename the local if you meant to keep using the import, or ignore the warning if the shadow is deliberate.

<a id="ag4002"></a>

## AG4002 — '&#123;name&#125;' is a reserved built-in; cannot be redefined.

*Default severity: error.*

The name is a reserved built-in and cannot be redefined. Built-ins are part of the language surface; redefining one would make its ordinary uses ambiguous.

**How to fix:** choose a different name for your definition.

<a id="ag4003"></a>

## AG4003 — '&#123;name&#125;' is a reserved built-in type; cannot be redefined.

*Default severity: error.*

The name is a reserved built-in type and cannot be redefined for the same reason built-in functions cannot: its ordinary uses must stay unambiguous.

**How to fix:** pick a different type name.

<a id="ag4004"></a>

## AG4004 — Function '&#123;name&#125;' is not defined.

*Default severity: error.*

A function was called that has no definition in scope and is not a built-in. The checker resolves every call against the functions visible in the file plus its imports.

**How to fix:** define the function, import it from the module that provides it, or fix a typo in the call.

<a id="ag4005"></a>

## AG4005 — Cannot reassign to constant '&#123;name&#125;'.

*Default severity: error.*

A `const` binding is fixed after its initial value: it cannot be reassigned. This assignment targets a name that was declared `const`.

**How to fix:** declare it with `let` if it needs to change, or assign to a different variable.

```agency
node main() {
  let count = 0
  const limit = 10
  count = count + 1
}
```

<a id="ag4006"></a>

## AG4006 — `&#123;keyword&#125;` is a reserved block keyword. Write `&#123;keyword&#125; &#123; ... &#125;` or `&#123;keyword&#125;(args) &#123; ... &#125;` directly — the `as` keyword is not supported on &#123;keyword&#125; blocks (there's nothing to bind).

*Default severity: error.*

This keyword introduces a block directly — you write it followed by braces (or parentheses then braces) — and it does not support an `as` binding, because there is nothing to bind. The `as` here is not valid on this block form.

**How to fix:** write the block without `as`, e.g. the keyword followed immediately by its `{ ... }` body.

<a id="ag4007"></a>

## AG4007 — Variable '&#123;name&#125;' is not defined.

*Default severity: error.*

The type checker walks every scope — nodes, function bodies, blocks — and resolves each name to a declaration. This error means a name was used with no `let`, `const`, parameter, or import that introduces it in reach.

**How to fix:** declare it before use (`let x = …` / `const x = …`), fix a typo in the name, or import it if it lives in another module. Agency has no implicit variables: a bare assignment like `x = 5` without a prior `let`/`const` is not a declaration.

<a id="ag4008"></a>

## AG4008 — '&#123;name&#125;' is not defined in '&#123;module&#125;'.

*Default severity: error.*

An import names a symbol that its target Agency module does not define. The checker resolves every `import { ... }` (and `import node { ... }`) against the actual exports of the file it points to, so a name the file never declares — often a typo, or a symbol that was renamed or removed — is an error.

**How to fix:** import a name the module actually defines, correct the spelling, or add the missing definition to the target file. Unlike an undefined bare call (which might be an uncatalogued JavaScript global), an Agency import is unambiguous, so this always errors.

<a id="ag4009"></a>

## AG4009 — Cannot find module '&#123;module&#125;'.

*Default severity: error.*

An import points at a module that does not resolve to any file. The path — a relative `./…` path, a `std::` module, or a `pkg::` package — was resolved the same way the compiler resolves it, and nothing exists there.

**How to fix:** correct the path, create the missing file, or install the package that provides it. Agency imports must resolve to a real module.

<a id="ag4010"></a>

## AG4010 — '&#123;name&#125;' is defined in '&#123;module&#125;' but is not exported. Add the 'export' keyword to its definition.

*Default severity: error.*

An import names a symbol that its target module defines but does not `export`. A plain `import { ... }` can only see `export`ed functions, types, and constants — a bare `def`/`type` without `export` is module-private. (Nodes are the exception: they are importable without `export`.) The compile path already rejects this; the type checker reports it too.

**How to fix:** add the `export` keyword to the definition in the target file, or import a symbol that is exported.

<a id="ag4011"></a>

## AG4011 — '&#123;name&#125;' is not accessible under --agency-only. It reaches JavaScript's Function or prototype chain, which pure Agency code may not use.

*Default severity: error.*

Under `--agency-only` (`typechecker.jsGlobals: "sandbox"`), a program may not read `constructor`, `prototype`, or `__proto__` from a value, spelled or as a string-literal key. Those property names walk from any value to JavaScript's `Function` and the prototype chain, which is a way for pure Agency code to reach the host with no interrupt. This is a best-effort compile-time catch; the runtime backstop is code-generation-from-strings being disabled.

<a id="ag4012"></a>

## AG4012 — Cannot redeclare parameter '&#123;name&#125;' with '&#123;declKind&#125;'. Reads after the redeclare would still see the parameter. Assign to it instead, or pick a different name.

*Default severity: error.*

A `let` or `const` inside a function or node body reuses the name of one of its parameters. Parameters and locals live in different slots at runtime, and a read after the redeclare still resolves to the parameter slot, so the new value would silently never be seen.

Assign to the parameter instead (`u = { tag: "b", n: 1 }`), or give the local a different name.

<a id="ag4013"></a>

## AG4013 — &#123;violation&#125;

*Default severity: error.*

The code was checked the strict way, `typecheck(source, strict: true)`, which is for code that will run sandboxed. Sandboxed code may import `std::` modules and `.agency` files inside its own directory, and nothing else. A TypeScript or JavaScript file, a Node module, a `pkg::` package, and a compile-time splice are all refused, because none of them raise interrupts and so nothing could ask before they run.

`compile` and `runFile` refuse the same things, so this error means the code could not have run.

**How to fix:** import the function from a `std::` module, or move the code it needs into an `.agency` file beside it.

<a id="ag4014"></a>

## AG4014 — '&#123;name&#125;' is a way to build code from a string at run time, which Agency does not allow. To write code with code, use a splice or a template.

*Default severity: error.*

Agency refuses the spelled-out ways to turn a string into running code, in every program, with or without `--agency-only`. Code built from a string at run time raises no interrupt, no policy sees it, and it is not split into steps, so a resume can run it again.

```ts
const total = eval("1 + 2")                          // AG4014
const add = new Function("a", "b", "return a + b")   // AG4014
const run = globalThis.eval                          // AG4014
const g = globalThis                                 // AG4014
const make = total.constructor.constructor           // AG4014
```

`globalThis` may only be used to read a member by name, such as `globalThis.Math`. `.constructor.constructor` on any value is `Function`.

**How to fix:** write the code directly. To write code with code, use a splice (`$( ... )`) or a template, which run when the program is compiled. A function you define or import under the name `eval` or `Function` is not refused.

This check reads what the source spells. It is not a security boundary: a property key built at run time gets past it. To run code you do not trust, use `--agency-only`.

<a id="ag4015"></a>

## AG4015 — Cannot declare '&#123;name&#125;' inside the `for` loop that has '&#123;name&#125;' as its variable. Reads after the declaration would still get the loop's item. Pick a different name.

*Default severity: error.*

A `let` or `const` inside a `for` loop reuses the name of the loop's variable. Every read of that name in the loop gets the loop's item, so the new value would never be seen.

```agency
for (n in [1, 2]) {
  let n = 99          // AG4015
  const changed = 99  // use another name
}
```

A name that a destructuring pattern or a `match` arm binds counts as a declaration too. A block inside the loop, such as `map(xs) as x { ... }`, has its own variables, so it may declare the name again.

This check runs whether or not the type checker is on.

**How to fix:** give the new variable a different name.

<a id="ag4016"></a>

## AG4016 — Cannot assign to '&#123;name&#125;' inside the `for` loop that has '&#123;name&#125;' as its variable. Use a new variable for the changed value.

*Default severity: error.*

A `for` loop's variable cannot be given a new value inside its loop. The loop passes the item in again when a paused program resumes, so a new value would be lost.

```agency
for (n in [1, 2]) {
  n += 10                // AG4016
  const changed = n + 10 // use a new variable
}
```

Setting a field of the item, as in `task.done = true`, is allowed, because it changes the item and not the variable. A block inside the loop, such as `map(xs) as x { ... }`, may declare its own variable with the same name and assign that.

This check runs whether or not the type checker is on.

**How to fix:** declare a new variable for the changed value.
