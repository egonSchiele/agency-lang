---
title: Type checking
description: Documents the `agency typecheck` (alias `tc`) command for type-checking one or more Agency files without compiling, including the `--strict` mode.
---

# Type checking

To type check one or more Agency files without compiling them:

```
agency typecheck foo.agency
agency tc src/
```

`tc` is a shorter alias. Arguments may be files, directories (scanned recursively for `.agency` files), or a mix of both. If no input is given, the type checker reads from stdin.

You can also pass a literal `-` to read from stdin explicitly, and mix it with file and directory arguments (for example, `agency tc src/ extra.agency -`).

## Files with splices

`agency typecheck` does not run the generators behind [splices](/guide/splices). It reports `AG8016` for a file that contains a `$( ... )`, exits 1, and still checks the other files. To check a file with a splice, compile it with strict type checking on in your `agency.json`:

```json
{ "typechecker": { "strict": true } }
```

`agency compile` then runs the generators and stops at the first file with a type error.

## Options

- `--strict` — enable strict mode. In strict mode, untyped variables are errors rather than being inferred. Use this if you want every variable to have an explicit type annotation.
