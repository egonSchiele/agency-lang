# How the statestack class works

## Params
- `this.stack`: an array containing the state of every frame in the stack.
  For each frame, it tracks the local variables, the arguments to the function
  or node, and what line the execution is currently on.
- `this.other`: this is where we store interrupt data. This could be better named.
- `this.nodesTraversed`: tracks which graph nodes have been visited during execution, used for resuming from the correct node after an interrupt.
- `this.deserializeStackLength`: tracks how many frames still need to be restored during deserialization (see below).

Note: global variables are now stored in the `GlobalStore` class (`lib/runtime/state/globalStore.ts`), not in the `StateStack`.

## More on global state
Note that since every agency file has its own state stack.
This means that we will only be tracking variables global to *that file*.
This should be fine since nodes and functions can't and shouldn't be able
to access global variables from other files.

But it does mean that when we restore state,
it's important to restore THE STATE STACK OF THE CORRECT FILE,
so that global variables are set correctly!

This is why we don't restore the `__stateStack` and `__global` variables right here.
Instead we run the correct node and pass the StateStack into that node,
so that the *node* can restore the global state, thus ensuring it will restore those values
to the `__stateStack` and `__global` variables local to its file.
This means you can import and call `respondToInterrupts` from ANY file, and as long as the
nodes of that file are part of the same graph, the state will get restored correctly. You
don't need to keep track of which node the interrupt is being returned from, and you don't
need to import it from that particular file. Any one will do.

## A scope releases its own frame

Every scope pushes a frame with `getNewState()` when it starts. When it ends,
it calls `release(frame)` with that same frame, and `release` removes the frame
wherever it is on the stack. It does not pop the top.

These are the scopes, and the places that release their frames:

1. A `def` body: the def wrapper in `lib/backends/typescriptBuilder.ts`.
2. A block argument: `blockSetup.mustache`.
3. A fork branch: `forkBlockSetup.mustache`.
4. A node, at a `goto`: `generateNodeCallExpression` in
   `typescriptBuilder.ts`.
5. An `llm()` call: the `finally` of `runPrompt` in `lib/runtime/prompt.ts`.
   A call that pauses keeps its frame for the checkpoint.
6. `withResumableScope`: `lib/runtime/resumableScope.ts`.

The top is not always the scope's own frame. Two scopes can be running on one
stack at the same time. The parent of a subprocess runs its handler chain for
every interrupt the child forwards, each on a copy of the same branch run, and
several can be in flight at once (`lib/runtime/ipc.ts`, `chainRun`). Callbacks
fired for a child's events start the same way. If two handler runs each pushed
a frame and the first to finish popped the top, it would take the other's
frame, and until the other finished the top of the stack would be a dead frame
(issue #1426).

Every scope has to release by identity, including the runtime's own. An
`llm()` call awaits the model between its push and its release. If it popped
the top, it could take a frame that another handler run pushed in that time,
and that run's `release` would later find its frame gone.
`tests/agency/subprocess/concurrent-handled-llm.agency` covers this.

A frame that is not on the stack when `release` is called is a desync, and
`release` throws. The throw happens in a `finally`, so it replaces what the
scope was returning: a def returns a failure, and a handler rejects. It is
loud on purpose, because every scope releases by identity, so a missing frame
means a bug.

`pop()` remains for code compiled by an earlier version of Agency, such as a
published package's checked-in `index.js`. Nothing the current compiler or
runtime emits calls it.

A `goto` releases the node's frame, `__stack`. That is right only in the
node's own body. Inside a block, the block's frame sits above the node's, and
the `goto` would end the block and leave the node running. The compiler
refuses a `goto` inside a block (AG1036, `lib/typeChecker/gotoChecks.ts`).

## The arguments of a resumed call

On a resume, the paused step runs again from its start. It works out the
arguments of its call again too, and they can come out different:

```agency
def countDown(left: number): number {
  left = left - 1
  interrupt("go on?")
  return left
}
```

`countDown(3)` pauses with `left` at 2, and the resume calls it with 3. A
function and a block both store their arguments with `__storeArguments`
(`lib/runtime/storeArguments.ts`), which decides for each argument by itself:

1. They differ: keep the saved value. It is what the finished steps used, and
   what the function's questions were asked about.
2. They are equal, and the passed value holds something a checkpoint cannot
   save: use the passed value. A JavaScript function, a class instance, a
   block, a function no restore can find again such as an MCP tool, and a
   frozen object such as a `static` are such values (`cannotBeSaved`). The
   saved copy has lost that part, and the passed value still has it.
3. They are equal, and the saved value, or an object inside it, is held
   somewhere else in the restored program: keep the saved value. See below.
4. They are equal otherwise: use the passed value. For a list or an object it
   is the one the caller holds, so a function that changes it still changes
   the caller's.

"Equal" means equal once written to a checkpoint (`sameInCheckpointForm`).
The whole rule is `resumesWithSaved` in `lib/runtime/resumedValue.ts`, and a
`for` loop uses it for the item of its paused round. An override given with
`restore(cp, { args })` or `agency resume --arg` is written after this.

Case 3 is for an argument the function gave a second name:

```agency
def addMilk(order: Order): string[] {
  const sameOrder = order
  interrupt test::ask("Add milk?", { q: "milk" })
  sameOrder.items.push("milk")
  return order.items
}

node main() {
  return addMilk({ items: ["bread"] })
}
```

The resume restores `sameOrder` and the saved `order` as one object
(`docs/dev/runtime/checkpointing.md`, "One object in two places"). The caller
builds `{ items: ["bread"] }` again and passes it, and that new object is
equal to the saved one. If `addMilk` took it, `sameOrder` would be a name for
an object nothing else holds, and the function would return `["bread"]`. It
keeps the saved one and returns `["bread", "milk"]`. A restore marks each
object it met in more than one place (`wasRestoredShared`), and that mark is
what case 3 reads.

Case 2 comes before case 3. An argument that holds a class instance and also
has a second name in the function keeps the passed value, and the second name
comes apart from it.

The rule holds for an argument with a live value inside it:

```agency
def runJob(job: any): string {
  job = { cmd: "safe", client: job.client }
  interrupt("run ${job.cmd}?")
  return job.cmd
}
```

`runJob({ cmd: "risky", client: liveClient })` asks "run safe?" and returns
"safe". `job.client` is then the saved copy of the client, a plain object
with its fields and no methods.

So a change to the caller's local does not reach a function that is already
paused. Take a caller with `const name = "Ada"` that calls `greet(name)`, and
`greet` pauses. Setting `name` to "Grace" in the caller changes what the
caller's later lines see. `greet` goes on with "Ada". To change what `greet`
sees, edit its own argument with `setArg`
(`docs/dev/runtime/checkpoint-patch.md`).

A package compiled before this rule stores its arguments itself, and keeps
overwriting the saved ones. A published package is compiled by the oldest
agency-lang that its peer range allows
(`docs/dev/stdlib/published-packages.md`). So it gets this rule only when the
floor of that range is raised to a release that has the rule.

### What the rule does not do

**A live object whose own fields changed is replaced by its saved copy.**
Take a connection that counts its uses. If the count changes while the run
waits for an answer, the passed and the saved connection differ, and the
function goes on with the saved one. A call such as `client.where()` then
fails with "client.where is not a function". The function fails. It does not
go on with an object that differs from the one it paused with.

**A difference that a checkpoint cannot hold is not seen.** A JavaScript
function is left out of a checkpoint, and an object with its own `toJSON` is
saved as whatever that returns. So a function that assigns another JavaScript
function to its parameter and then pauses gets the caller's function back
after the resume.

**A copy the function made of its argument is lost.**

```agency
def plan(tasks: string[]): string[] {
  tasks = tasks.concat([])
  interrupt("go on?")
  tasks.push("extra")
  return tasks
}
```

Call it as `plan(mine)` with `mine` set to `["first"]`. With no pause, `mine`
is still `["first"]` afterwards. With a pause and an approval, `mine` is
`["first", "extra"]`. The copy equals the list that was passed, so the resume
gives `plan` the caller's list. Telling the two apart would need the frame to
record which parameters the function assigned to, and it does not.

## Serialization and deserialization
### Serialization
All the state for a function or node is being tracked in one of the frames of the stack.
When you create a function like this, for example:

```agency
def greet(name: string) {
  greeting = "Hello, ${name}!"
  return greeting
}
```

the generated TypeScript code will look similar to this:

```function greet(name: string): string {
  const __stack = __stateStack.getNewState();
  const __self = __stack.locals;
  const __args = __stack.args;

  save arguments to the stack
  __args["name"] = name;

  function body
  __self.greeting = `Hello, ${__args.name}!`;

  return __self.greeting;
}
```

Those variables are in fact not local to that function. They are being set on a stack frame. This means when we need to save the current execution state and return to the user due to an interrupt, the state was being tracked on a single object named `__stateStack`, so we just need to JSON stringify that object and return it to the user.

### Deserialization
I already explained above how we restore the state inside a graph node to ensure that the global state is being set correctly. But how do we restore the state local to each function or node? Well, suppose the initial flow went like this:

```
- node sayHi
    - greet("Alice")
        - interrupt
```

We started at a node `sayHi`, we called a function `greet` and the `greet` function returned an interrupt. At this point, the stack looks something like this:

```
["<state for sayHi>", "<state for greet>"]
```

Notice that no matter what node or function you're in, *the state for that node or function is the last object in the stack*. That way, if that node or function calls another function, that function's state will get appended to the end, and we get this nice stack functionality where we can push and pop frames on and off.

Now, when we restore state, we'll be starting at the node `sayHi`. We want to restore the state, so we shift it off the stack:

```
"<state for sayHi>" <-- ["<state for sayHi>", "<state for greet>"]

// new stack:
["<state for greet>"]
```


Since we're currently in the `sayHi` node, the state for this node needs to be the last object on the stack! So we shift the state off the stack and immediately append it to the end of the stack:

```
// shifting off
"<state for sayHi>" <-- ["<state for sayHi>", "<state for greet>"]

// new stack:
["<state for greet>"]

// pushing back on
["<state for greet>"] <-- "<state for sayHi>"

// new stack:
["<state for greet>", "<state for sayHi>"]
```

From here, `sayHi` calls `greet` again and the same thing happens. `greet` gets this frame because it is the call that made it, as "Which saved frame a call gets" below explains.

```
// shifting off
"<state for greet>" <-- ["<state for greet>", "<state for sayHi>"]

// new stack:
["<state for sayHi>"]

// pushing back on
["<state for sayHi>"] <-- "<state for greet>"

// new stack:
["<state for sayHi>", "<state for greet>"]
```

That's a funny roundtrip we took! But, this allowed us to restore state to this function or node, since its state is tracked in the last frame, and the last frame now contains the restored state.

What if the create function calls a new function `foo` that wasn't previously on our stack? Now we need to make sure we no longer do this funny round trip and we just push a new frame onto the stack for `foo`:

```
// new stack for foo:
["<state for greet>", "<state for sayHi>"] <-- ["<state for foo>"]

// new stack:
["<state for greet>", "<state for sayHi>", "<state for foo>"]
```

How do we know when to change this behavior? This is where the `deserializeStackLength` variable comes in. Every time we're in deserialize mode and we shift a frame off the stack, we decrement `deserializeStackLength`. Once `deserializeStackLength` is at zero, we know all state has been restored and we no longer need to shift frames off.

A frame that is still in the first `deserializeStackLength` places is waiting for its call.

## Which saved frame a call gets

On a resume, the paused step runs again from its start. Each call it makes
has to get the frame that call had before the pause. Take this step, where
`save` paused:

```agency
const saved = save(first) catch save(second)
```

Every frame records the call that made it, in `calledFrom`
(`lib/runtime/state/calledFrom.ts`). It has three parts:

- `frame`: the frame of the function that made the call. In a checkpoint this
  is the frame's position on the stack.
- `stepPath`: the step the call was made in.
- `number`: 0 for the step's first call, 1 for its second, and so on. The
  count is on the `Run` (`calls`), and every run made from that one shares it.

`getNewState(calledFrom)` looks for a saved frame that is still waiting and
matches all three. There are three outcomes:

1. **One matches.** The call gets it.
2. **None matches, and another call of the same step is waiting.** The call
   gets an error. In the example above, `save(second)` paused, and the resume
   runs `save(first)` again. The error names both functions and says to move
   the first call to its own line.
3. **None matches, and nothing from this step is waiting.** This is a new
   call, and it gets a new frame.

A caller can also skip the paused call. A helper might read a clock and take
the other side of an `if`. So when a step finishes, and when a function
returns, `refuseSkippedCall` looks for a saved frame of theirs that is still
waiting. Finding one is an error too. Without it the function would return
normally and the approved work would never be done.

A resume can also stop again before it reaches the call, for a debugger stop.
That is not an error, and the saved frame keeps waiting. A guard's trip does
not stop it there: the trip waits until the paused call has its frame (see "A
guard's trip during a resume" in `docs/dev/runtime/interrupts.md`).

Three kinds of frame have no such record:

- **A node's frame, and the first frame of a fork branch.** They have no
  calling frame. A branch has a stack of its own, found by its key, so there
  is nothing to mix up.
- **The first call on a tool's stack.** Its caller is on another stack, so
  `frame` is null. `stepPath` and `number` still count.
- **A call a handler or a callback makes.** `number` is null. A handler and a
  callback never pause, and they run again from the start on a resume, so
  these calls always get a new frame. A checkpoint taken inside one holds its
  frames, and `deserializeMode` drops them.

### Refusing a pause that could not be resumed

An error on the resume comes too late, because a person has already answered.
So a raise looks for the problem first (`whyPauseCannotResume`):

```agency
saved ??= save("${stamp()}")
```

`stamp` finishes, and then `save` raises an interrupt. The handlers are asked
as always. When none settles it, the raise becomes a rejection with the same
message the resume would give, and nobody is asked.

- A finished call is noted on the step's count (`CallCounter.finished`) when
  its frame is released. A call that paused has not finished.
- The check covers the raising frame and every caller above it, also across a
  fork branch or a tool call (`StateStack.holder`).
- For a child process, the parent checks the call that started the child, and
  answers with a rejection.
- When the earlier call is still running, as it can be under `Promise.all`,
  the raise goes ahead. The checkpoint holds both frames, and each call gets
  its own back. The checkpoint is taken at the raise, and the resume does the
  rest of the earlier call from there. The raise stops the run, which stops a
  `sleep` or a model call in the earlier call too. Anything the earlier call
  still does before it stops happens a second time on the resume. This is why the
  guide says to use `Promise.all` only with calls that cannot pause.
- `ready && save(b)` makes one call, so nothing is refused.
- A TypeScript helper can finish a call and then raise with `run.interrupt`.
  A resume runs the helper from its start and would make that call again, so
  the raise is refused too (`stepRunsAgain`). An `interrupt` statement looks
  for its answer before it works out its message, and a call in the message has
  a statement of its own. So `interrupt("save ${stamp()}?")` runs `stamp` once,
  and nothing is refused.

A debugger stop and `pauseSignal` are not raises. They still end in the error
on the resume.

### Checkpoints from an earlier version

A checkpoint written before `calledFrom` existed cannot be matched this way.
`CHECKPOINT_FORMAT` in `lib/runtime/state/checkpointStore.ts` is how such a
checkpoint is recognised and refused. See "Checkpoints from an older
version" in `docs/dev/runtime/checkpointing.md`.
