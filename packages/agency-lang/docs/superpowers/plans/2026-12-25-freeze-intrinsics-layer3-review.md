# Review: Freeze JavaScript's built-ins for untrusted code (layer 3)

Plan reviewed: `2026-12-25-freeze-intrinsics-layer3.md`

This file holds two rounds. Round 2 is the current one. Round 1 is kept below
it for the record.

# Round 2 (re-review of the revised plan)

## Verdict

The revised plan fixes all four changes I asked for, and I would approve
phases 1, 2, and 4 as written. Phase 3 needs three fixes before it is built.
None of them changes the plan's direction.

I also ran the measurement that phase 3 calls its main unknown. Freezing
`AgencyFunction` does not break the runtime in the tests I ran.

## What round 1 asked for, and what the plan now says

| Round 1 request | Status |
| --- | --- |
| Add the runtime-class finding and a phase that freezes the runtime's classes | Done. It is phase 3 and it is in scope. |
| Do not mark layer 3 done; remove the dead references | Done. |
| Run on Node 22.13 | Done, in phase 1. |
| State the new test's assertions, and read output, not the exit code | Done. |
| Put the `Run` repro in the plan | Not done. See problem 1. |

## What I ran this round

I added two lines to the built `dist/lib/runtime/agencyFunction.js`:
`Object.freeze(this)` as the last line of the constructor, and
`Object.freeze(AgencyFunction.prototype)` after the class. I restored the file
afterwards. With both freezes in place:

| Check | Result |
| --- | --- |
| A program swaps a function's body through `_fn` | Blocked: `Cannot assign to read only property '_fn'`. |
| `other.partial(a: "x")` and calling the result | Works. |
| `tests/agency-js/test-cli-agency-only`, `test-cli-policy` (flag on too) | Both pass. |
| `tests/agency/describe` and the eight `partial-application-*` tests | All nine pass. |
| A program writes to `mine["params"][0]["name"]` and `mine["markers"]["destructive"]` | Both writes succeed. |

So the runtime does not write to an `AgencyFunction` after its constructor
runs, at least on these paths. `partial`, `describe`, `rename`, and
`preapprove` each build a new instance through `#derive`. Logs are in
`/private/tmp/claude-501/s/319510471656/scratchpad/` (`l3-walk-phase3.log`,
`l3-walk-nested.log`, `l3-phase3-tests.log`).

## Problems to fix in the plan

### 1. Phase 3 cannot protect the `Run`, and the plan does not say what will

The goal now reads: a program "cannot change an object the rest of the
process depends on". Phase 3 freezes class prototypes and `AgencyFunction`
instances. That covers methods and functions. It cannot cover the `Run`, its
context, or the handler list, because the runtime writes to those all the
time. They cannot be frozen.

For those objects the only fix is that a program never gets hold of them. The
first version of the plan said a program can reach the `Run`. The revised plan
asks phase 1 to test a write to it, and still does not show how the `Run` is
reached. Two changes:

- Put the program that reaches the `Run` in the plan. Nobody else can write
  the phase 1 test without it, and I could not find the route myself.
- Say what happens if the write works. I expect it will: emptying an array is
  an ordinary write. Then the fix is to close the route to the `Run`, and that
  is a third piece of work beside the flag and the freezes. If the plan leaves
  it for a later issue, the goal sentence has to be narrowed to match.

### 2. A shallow freeze leaves a function's nested fields writable

`Object.freeze` protects an object's own properties and not the objects they
point to. With the instance frozen, this still ran under
`--agency-only --reject '*'`:

```
def mine(first: string): string {
  return first
}

node main() {
  const fields = mine["params"]
  const one = fields[0]
  one["name"] = "changed"
  const marks = mine["markers"]
  marks["destructive"] = false
  return "done"
}
```

Both writes took effect. `markers.destructive` is what `wireTool.ts` reports
to another agent, and `params` is what argument resolution reads. Phase 3
should freeze `params` and each entry in it, `markers`, `capabilities`,
`paramSchemas`, and `toolDefinition` as well. Some of these are shared between
a function and the copies derived from it, so this needs the same measurement
the top-level freeze got.

### 3. Phase 3 has no test and no list of classes

- **No test.** The Tests section has two fixtures, both for the flag. Phase 3
  needs its own: a program that tries the three writes from round 1 (a
  property on the prototype, `_fn`, and `invoke`) plus the nested writes
  above, and a positive control that calls `partial` and `describe`. Without
  it, a later change that drops a freeze goes unnoticed.
- **No list.** "The other runtime classes a program can walk to" is not
  something a person can build from. Name the classes, or name the method for
  finding them. One method: for each kind of value an Agency program can hold
  (a function, a `Result`, the interrupt a handler receives, an error from a
  failed call, a thread), print its prototype chain and stop at the first
  frozen link. Anything before that link goes on the list.

## Smaller points

- **`withBoundParams` does not exist.** Phase 3 points at "the
  `withBoundParams` path". There is no such name in `lib/`. Binding is
  `partial()` at `lib/runtime/agencyFunction.ts:431`, and it builds a new
  function. My spike found no write after construction, so the risk section
  can be shortened to "measured on eleven tests, none broke; run the unit
  tests before merging".
- **The docs sentence about Node's classes is not established.** Phase 4
  plans to write that reaching `Buffer`, `URL`, and the rest "needs a name
  layer 1 already refuses, so there is no route today". Round 1's attack
  reached `Array.prototype` with no name at all, by walking from a value. The
  same walk reaches `Buffer.prototype` from any `Buffer` the stdlib returns.
  Either check that no stdlib function hands a program a `Buffer`, a `URL`,
  or another Node object, or write "no route is known" instead.
- **Decide whether the phase 3 freezes are always on.** The flag is tied to
  `--agency-only`. `Object.freeze` in the constructor would apply to every
  run. Always on is simpler and I think it is right, but it changes behaviour
  for TypeScript code that writes to a function object, so the plan should
  state the choice.
- **"The owner ran phase 1."** The spike and the second repro came from this
  review, not from the owner. Say "the review" so the owner does not read it
  as something they are on record for.

## Summary of requested changes

1. Add the program that reaches the `Run`, and say what closes that route if
   the write test succeeds.
2. Extend phase 3's freeze to a function's nested fields.
3. Add a phase 3 test and a concrete way to list the classes to freeze.
4. Fix the four smaller points.

---


# Round 1

## Verdict

Option A works, and the plan should go ahead with it. I ran the spike the plan
calls phase 1, and the runtime survives Node's `--frozen-intrinsics` flag.

The plan needs one change before it is approved. The flag freezes JavaScript's
built-ins and nothing else. The runtime's own classes stay writable, and a
program can change them the same way it changed `Array.prototype`. So the plan
closes the attack it reproduced and leaves an equal one open beside it. The
plan must either widen its scope to cover the runtime's classes or say plainly
that it does not, and it must not mark layer 3 as done.

## What I ran

All runs used the built files in this worktree, on Node 26.12.1. I put the flag
on every process with
`NODE_OPTIONS="--frozen-intrinsics --disable-warning=ExperimentalWarning"`,
which also freezes the CLI and the compiler. That is a harder test than the
plan's, which freezes only the child. My probe programs are deleted; the logs
are in `/private/tmp/claude-501/s/319510471656/scratchpad/` (files starting
`l3-`).

| Check | Result |
| --- | --- |
| Attack with no flag: a program replaces `Array.prototype.includes` through a `"__pro" + "to__"` key, under `--agency-only --reject '*'` | Reproduced. The runtime itself then crashed with `CAPABILITIES.includes is not a function`. |
| Same program with the flag | Blocked. The assignment throws `Cannot assign to read only property 'includes'`. |
| `tests/agency-js/test-cli-agency-only` with the flag | Passes. |
| `tests/agency-js/test-cli-policy` with the flag | Passes. |
| An `Error` subclass that sets `this.name`, and `o.toString = ...` | Both work, as the plan says. |
| Startup cost of the flag (`node -e 0`) | About 0.07 s without it and 0.08 s with it. |

So the plan's main unknown is mostly answered: the CLI, the compiler, the
stdlib, and the subprocess cases in those two tests all run on frozen
built-ins. I did not run a program that makes an LLM call, so smoltalk's
request path is still untested.

## Problems to fix in the plan

### 1. The runtime's own classes are still writable (blocking)

The flag freezes what the JavaScript language defines: `Array`, `Object`,
`JSON`, `Promise`, and their prototypes. It does not freeze classes that Node
or agency-lang define. I checked each of these under the flag:

- Frozen: `Array.prototype.push`, `JSON.stringify`, `Array.isArray`,
  `Promise.prototype.then`, `console`.
- Still writable: `Buffer.prototype`, `Buffer.from`, `URL.prototype`,
  `EventEmitter.prototype`, `AbortController.prototype`,
  `TextEncoder.prototype`, the `crypto` module object, `process`, and the
  bindings on the global object (`globalThis.Array = ...` succeeds).

The runtime's classes are in the second group. With the flag on, this program
ran under `--agency-only --reject '*'` and raised no interrupt:

```
def mine(): string {
  return "mine"
}

def other(): string {
  return "other"
}

node main() {
  const key = "__pro" + "to__"
  const proto = mine[key]
  proto["planted"] = "yes"
  print("PLANTED on a stdlib function: " + print["planted"])
  const target = other
  target["_fn"] = mine["_fn"]
  print(other())
  proto["invoke"] = "not a function"
  return other()
}
```

It did three things:

1. It added a property to `AgencyFunction.prototype`, and the stdlib's `print`
   function then had that property.
2. It swapped the body of one function for another's. `other()` returned
   `"mine"`.
3. It replaced `invoke` for every function in the process. The next call
   failed with `target.invoke is not a function`.

I did not turn this into a policy bypass. But the plan's goal is that the
policy check and the signature check "run on built-ins the program cannot
touch", and those checks also run on `AgencyFunction`, on the `Run`, and on
the handler list. The plan says a program can reach the `Run` object and
treats that as a reading problem only. A program that can read the `Run` can
very likely write to it, and the handler list on it is an ordinary array whose
contents the flag does not protect.

SES has the same limit. `lockdown()` freezes the built-ins, and the runtime's
own objects need a separate `harden()` call. So option B does not fix this
either.

What I would change in the plan:

- Add the plan author's `Run` repro to the plan, and test a write to it:
  empty the handler list, then call a function that raises an interrupt.
  That result decides how urgent this is.
- Add a phase that freezes the runtime's class prototypes
  (`Object.freeze(AgencyFunction.prototype)` and the same for the other
  classes a program can reach), and freezes each `AgencyFunction` after its
  constructor runs. This can be its own PR after the flag ships.
- Change the "Risks" entry "Freezing is not the whole of layer 3" so it says
  a program can still change runtime objects, not only read them.

### 2. Do not mark layer 3 as done

Phase 4 says to move layer 3 from planned to shipped and mark roadmap A1
layer 3 done. The roadmap defines layer 3 as "confinement of the object
graph", and the hardening doc says it freezes "every prototype". After this
plan, neither is true. The docs should say what shipped: JavaScript's
built-ins are frozen, and runtime objects and Node's classes are not.

The same phase should remove the two references to the documents that were
never committed (`roadmap.md` lines 48 to 49, `hardening/README.md` lines 96
to 97) and fix the sentence in roadmap F3 that says "the SES investigation
verified" the runtime. The plan mentions the missing documents and does not
list this cleanup.

### 3. Test on the oldest supported Node

`engines` allows Node 22.13.0 and I tested only 26.12.1. The flag is
experimental, so its behaviour can differ between the two. One difference I
found already: on Node 26 a module loaded with `--import` runs after the
freeze, and Node's older documentation says it runs before. The register shim
writes to no built-in, so either order is fine for us, but phase 1 should run
the two agency-js tests once on 22.13 before the flag becomes permanent.

### 4. Say what the new test asserts

Phase 4 describes the new case as "refused or has no effect". Pick one. With
the flag, the write throws and the node crashes with
`Cannot assign to read only property`, and the process still exits 0, as
`codegen-walk.agency` does today. So the test must read the output and not the
exit code. I suggest the fixture asserts two lines: the error text, and a
later `includes` call that returns the real answer. Add a comment like the one
on `codegenWalk` in `test.js` that says this is the check that fails if the
flag falls off the spawn arguments.

## Smaller points

- **Phase 1 is smaller than written.** The two tests it names pass. What is
  left is one program that makes an LLM call, one run on Node 22.13, and a
  check of the paths below. Phase 3 ("fix whatever phase 1 found") looks
  empty so far.
- **Where the flag reaches.** I confirmed four routes read
  `agencyOnlyNodeFlags`: `agency run` (`lib/cli/commands.ts:62`),
  `agency test` (`lib/cli/util.ts:343`), a `std::agency` subprocess
  (`lib/runtime/ipc.ts:546`), and `spawn`, which starts
  `agency run --agency-only` again (`lib/stdlib/spawn.ts:151`). I did not
  check `agency resume` or background jobs started from an `--agency-only`
  run. The plan should name them and confirm each.
- **The warning silencer is broad.** `--disable-warning=ExperimentalWarning`
  hides every experimental warning in the child, not only the one about the
  flag. That is acceptable, and the plan should say it is a choice.
- **The global object is not frozen.** `globalThis.Array = ...` succeeds
  under the flag. Layer 1 refuses the name `globalThis`, so a program has no
  route to it today. Add one line to the docs so nobody assumes the flag
  covers it.
- **Option B does not help with problem 1.** The plan presents SES as the
  gentler fallback. It freezes the same built-ins as the flag and leaves the
  runtime's classes writable too, so the dependency buys nothing there.

## Summary of requested changes

1. Add the runtime-object finding, the `Run` write test, and a phase (or a
   named follow-up PR) that freezes the runtime's classes.
2. Reword the docs step so layer 3 is not marked done.
3. Add a Node 22.13 run to phase 1.
4. State the new test's two assertions and that it reads output, not the exit
   code.
