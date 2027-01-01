**String interpolation is out of scope.**

## The owner's decisions, January 1, 2027

These came after the review below, and win wherever the two disagree.

- **Secrets use whole-string matching, not marks.** This is the owner's idea. A program value exactly equal to a secret's value is saved as a reference to the secret, and filled in again on resume. Never match part of a string. It replaces steps 8, 9 and 13, and finding 2 below. Check step 12 against it. The plan must confirm that every saved program value goes through the match, messages and branch results included.
- **The secret checks go in the type checker.** A user who leaves it off does not get them. This replaces the placement in step 11, and finding 3 below.
- **`try` keeps tags**, as does a `catch` fallback.
- **A note is copied by one rule:** get the value and its note, then store both. This replaces the before/after split in finding 1 below.

# Second review: Rework tags and secrets before either PR merges

**Verdict: nearly ready. Make the three changes below, then build it.**

I reviewed the plan as revised on January 1 at 10:55, against the `global-secrets` branch at `550e9e474`. The revision answers every finding in the first review. Its one departure, keeping the current `restore()` rule, is a good choice.

The findings below are about text that is new in this version. I ran small programs for findings 1, 4 and 5. The rest comes from reading the code.

## Change before building

### 1. `compileValue` does not say when the tags are read

The plan defines `tags` as "code that reads the value's tags". The assignment then emits `before`, the assignment, and the write. That order is right for a call and wrong for a copy:

```ts
current = current.next
```

After this assignment, `current.next` is a different place. Reading its tags then gives the wrong ones. #1789 handles this today by saving the tags in `__copyTags` before it assigns, and I confirmed that it works.

A call is the opposite. Its tags exist only after the call has run.

**Change:** `compileValue` puts the read for a copy into `before`, and returns the name of the constant as `tags`. Then `tags` is always safe to use after the assignment. Add `current = current.next` as a test. I found no test for it in `tests/agency/shadow/`.

### 2. Step 13's search should list what it skips

The plan lists the places to search: arguments, locals, globals, saved arguments, messages, results and drafts. A checkpoint holds program values in other places too:

- the interrupt data of a paused fork branch (`interruptData`)
- callbacks registered in a scope (`scopedCallbacks`)
- held connections and held jobs
- the stack's `other` record

For example, a fork branch pauses on an interrupt whose data is `{ text: "Send with ${KEY}?" }`. The search refuses that checkpoint today. With the plan's list, the key would be saved as plain text with no error. A field added to checkpoints later would have the same gap.

**Change:** search everything except a short list of fields that only the runtime writes:

- module paths, function names, scope names and step paths
- ids, trace ids and code fingerprints
- the module and name of a stored function reference

The last one matters for the plan's own test. A local that holds a function from a file under `tests/` stores that path inside the value.

Add a test for the fork branch above.

### 3. Step 11 must cover programs compiled from a string

`checkTreeRefusalsOrThrow` runs only for programs compiled from files. `lib/compiler/compile.ts` compiles programs from a string, and keeps its own list of these checks. Today the builder's error covers both. After step 11, `secret B = f(A)` in a program compiled from a string would be refused only when it runs.

**Change:** add the new check to the list in `compile.ts`, with a test through `compileSource`.

## Correct in the plan

### 4. The `catch` row describes new behaviour

The row says a `catch` gives the tags of the success value "or of the fallback", covered by `more.agency`. The fallback has no tags today:

```ts
const fallback = fails() catch key
getTags(fallback)     // {}
```

Every fallback in `more.agency` is the plain string `"none"`. The new behaviour is right, because the fallback is a direct copy. Mark it as new and give it a test.

### 5. A checked record parameter loses its fields' tags

Step 4 keeps the tags of a checked parameter when the value is unchanged. That works for a string. A record is copied by the check, and its fields' tags are lost today:

```ts
def send(headers: Headers!): Result<any> {
  return success(getTags(headers.auth))    // {}, and the caller's field has a tag
}
```

If the field holds a secret, the next pause is refused. The error is clear, so I would list this as a known limit in the guide and leave it out of this work.

### 6. The `switch` checks expression kinds only

The plan says a new kind of expression will not compile until someone gives it a row. That is true. It does not cover a new operator, because `??`, `||`, `catch` and pipes are all one kind, `binOpExpression`.

**Change:** use a second `switch` on `Operator`, also with no default case.

### 7. Measure the timing again after step 3

The first version measured again in step 6, and that step is gone. Step 3 replaces generated code with calls to helpers, so the earlier numbers may not hold. Add the 10% check to step 3.

### 8. Two small corrections

- The nested ternary in `taggedReviver.ts` came in with #1790. Move that cleanup to PR 2.
- "Every step lists a test that fails before the change" is not true of steps 2, 7 and 10. They are meant to change no behaviour, so their tests should pass before and after. Say that.

## The two decisions

**`try f()`: I would include it.** A pipe already does the same job: `__pipeBind` wraps a value in `success` and puts the call's tags on `value`. With `try` included, the rule has no exception: a Result made from a value keeps that value's tags. It also avoids refusing `try getKey()`, which is a likely way to read a secret. If the change to `__tryCall` turns out larger than one optional argument, stop and list it as a limit.

**A general "result ignored" check: agree, a separate ticket.**
