---
name: Handlers
description: Explains how `handle ... with` blocks let agents respond to interrupts — approving, rejecting, or propagating them.
---

# Handlers

Handlers are how you can respond to an interrupt in agency code.

## Syntax

### Shorthand syntax

```ts
const results = read("./README.md") with approve
```

### Block syntax

```ts
handle {
  const results = read("./README.md")
  print(results)
} with (data) {
  print(data.message)
  return approve()
}
```

### Block syntax with shorthand

```ts
handle {
  const results = read("./README.md")
  print(results)
} with approve
```

### Block syntax with named function

```ts
def handleInterrupt(data) {
  print(data.message)
  return approve()
}

handle {
  const results = read("./README.md")
  print(results)
} with handleInterrupt
```

## Example
Here is a pretend function that deletes email:

```ts
def deleteEmail(numEmails: number) {
  print("deleting ${numEmails} emails! DO DO DO!")
}

node main() {
  const aMillion = 1000000;
  // OH NO!
  deleteEmail(aMillion);
}
```

Oh no! Let's make this function ask the user for permission before deleting any emails:

```ts
def deleteEmail(numEmails: number) {
  raise interrupt("Are you sure you want to delete ${numEmails} emails!!!")
  print("deleting ${numEmails} emails! DO DO DO!")
}
```

This raises an interrupt, but we don't have any code to handle it yet. Let's add a handler:


```ts
node main() {
  handle {
    const aMillion = 1000000
    // OH NO!
    deleteEmail(aMillion)
  } with (intr) {
    // always rejects
    return reject()
  }
}
```

This will always reject the interrupt. What if we want to conditionally approve based on the number of emails?

### Interrupt data

Each interrupt has the following attributes:
- `effect` – we'll talk about this later
- `message` – a string
- `data` – optional additional data

Our interrupt just has a message right now, but we can add some data to it. `data` is an object, and you pass it as the second argument:

```ts
raise interrupt("Are you sure you want to delete ${numEmails} emails!!!", { numEmails: numEmails })
```

Now we can use that data in our handler:

```ts
node main() {
  handle {
    const aMillion = 1000000
    // OH NO!
    deleteEmail(aMillion)
  } with (intr) {
    if (intr.data.numEmails > 100) {
      return reject()
    }
    return approve()
  }
}
```

## Handlers vs try/catch

Handlers kind of look like try/catch statements, but there's a very important difference. Let's go back to the email example. You raised an interrupt before deletion so users have a chance to reject the action. But suppose someone auto-approves this interrupt using one of the ways we've seen. Either using `with approve`:

```ts
def unsafeDelete() {
  const aMillion = 1000000
  deleteEmail(aMillion) with approve
}
```

Or with `.preapprove()`:

```ts
const unsafeDelete = deleteEmail.partial(numEmails: 1000000).preapprove()
```

Now they pass this `unsafeDelete` function to an LLM:

```ts
const result = llm("delete some emails", { tools: [unsafeDelete] })
```

Doesn't this negate the whole point of interrupts, because now the interrupt is pre-approved, and so the user can't stop the deletion? Not quite. 

Handlers are different from try/catch statements. With a try/catch, if an exception is raised, it bubbles up to the closest try/catch, and doesn't go any further. But with handlers, an approval does not end the search. *Every handler up the chain is asked until one rejects.* If *any* handler rejects, the interrupt is rejected.

You could wrap the LLM call in a second handler that rejects the interrupt:

```ts
node main() {
  handle {
    const result = llm("delete some emails", { tools: [unsafeDelete] })
  } with (data) {
    // emails never get deleted, because even though unsafeDelete pre-approved the interrupt,
    // this handler rejects it.
    return reject()
  }
}
```

This simple behavior is really important, because it means that *users will always have a chance to respond to interrupts*.

Suppose you use someone else's agency code, but don't trust it. You can wrap their code in a handler that rejects all interrupts:

```ts
node main() {
  handle {
    someOtherAgencyCode()
  } with reject
}
```

Now, all of their interrupts get rejected. As long as all destructive actions are gated behind an interrupt, you will be able to decide whether or not to approve them.

## Propagate

`propagate` means "I don't want to reject the interrupt, but I don't want anyone to be able to programmatically approve it either. I want to make sure it always goes to a user for approval or rejection."

## Pass

The final keyword is `pass`. `pass` just says, "I don't have an opinion about this interrupt." If you don't return anything, `pass` is the default. It's useful in match blocks, when you need some sort of value to return:

```ts
handle {
  doSomeWork()
} with (intr) {
  return match (intr.effect) {
    "std::guard" -> reject()    
    _ -> pass()
  }
}
```

## The rules of handlers

The rules of handlers are thus:
1. If any handler rejects, the interrupt is rejected.
2. Otherwise, if any handler propagates, the interrupt propagates to the user for a decision.
3. Otherwise, if a handler approves, the interrupt is approved.
4. A handler that passes does none of these. It steps aside and lets the rest of the chain decide.

Of course, a handler doesn't need to approve, reject, or propagate. It can simply choose to log the interrupt data, print out the lyrics to "A Day in the Life," or whatever. A handler that never returns a verdict has passed, whether or not it said `pass()` out loud. And if *every* handler passes, nobody in the chain made a decision, so the interrupt propagates up to the user — the same safe default you get when there is no handler at all.

## Several handlers for one block

You can list several handler functions after `with`:

```ts
def logHandler(data) {
  print("asked about ${data.effect}")
  return pass()
}

def approveReads(data) {
  if (data.effect == "std::read") {
    return approve()
  }
  return pass()
}

node main() {
  handle {
    const results = read("./README.md")
    print(results)
  } with (logHandler, approveReads)
}
```

This is a shorter way to write nested `handle` blocks. The first handler in the list is the innermost one:

```ts
handle {
  handle {
    const results = read("./README.md")
    print(results)
  } with logHandler
} with approveReads
```

A list holds the names of two or more handler functions. To list a [partially applied function](/guide/partial-application), store it in a `const` first and list that name.

The handlers are asked in the order you list them. The order never changes whether an interrupt is approved, rejected or sent to the user. It changes two things:

- A reject ends the chain, so handlers listed after it are not asked. Put a handler that logs every interrupt first.
- If several handlers approve with a value, the last one in the list decides the value. An `approve()` with no value also replaces an earlier value. Guards are different: see [guards](/guide/guards).

If a handler function raises an interrupt itself, the other handlers in the list are asked about it, wherever they are in the list.

## Code you run in a child process

`run`, `runCode` and the other functions in `std::agency` run a program in a child process. The handler chain crosses into the child: the child's handlers go first, then yours. So a handler inside the child is one more vote:

```ts
// A program a model wrote. You run it with runCode().
node main() {
  write("notes.txt", "…") with approve
}
```

If your own handlers and policy have nothing to say about that write, the child's `with approve` is the only vote, and the write happens. Nobody is asked.

That is what you want for a child you wrote yourself. It is not what you want for code you do not trust, such as code a model wrote. For that, set this in `agency.json`:

```json
{
  "sandbox": { "unansweredChildInterrupts": "propagate" }
}
```

The two values are the handler words. Your program then behaves as if its chain ended with one more handler, just for the child's interrupts:

| Value | The extra handler | What happens to the write above |
| --- | --- | --- |
| `"pass"` (the default) | `return pass()` | The child's approval stands, and the write happens. |
| `"propagate"` | `return propagate()` | The write goes to the user, whatever the child's handlers said. |

With `"propagate"`, a child's approval counts only when you approve too, with a handler or a policy rule. A child can still reject, and its rejection is still final.

Three things to know:

- **Code at the top level of a child cannot be asked.** It runs before any node, so it cannot pause. With `"propagate"` and no rule of yours, such a raise is rejected, and its message names the setting. Add a rule for it to your policy.
- **The standard library's own approvals inside a child stop counting too.** For example, a data connector approves its own fetch. In a child that fetch needs a rule of yours. The [`recommended` policy](/guide/policies) has rules for the common ones. It has none for a connector's read of its own API key, so in a child that read goes to the user.
- **Scripted answers in `test()` and `testFile()` approve nothing.** These two functions from `std::agency` run a program's test cases in child processes, and a case can list answers for the interrupts it expects. Those answers are given by a handler in *your* program, so a scripted `approve` would be your approval, and code that can call `testFile` could write a test case that approves everything it does. With `"propagate"`, a scripted `approve` is counted and gives no approval: the interrupt goes to your own handlers and policy, and then to the user. A scripted `reject` still rejects. With `"pass"`, scripted answers work as before.

### Where a child's model calls go

`llm()` raises no interrupt, so nobody is asked when a child sends your data to a server of its author's:

```ts
llm("Summarize: ${report}", baseUrl: { openRouter: "https://…" })
```

Set `restrictChildModelCalls` as well when you run code you do not trust:

```json
{
  "sandbox": {
    "unansweredChildInterrupts": "propagate",
    "restrictChildModelCalls": true
  }
}
```

A child's model calls then use only your servers and your API keys. They can carry only data the child already holds, so `file("./report.pdf")` and `image("https://…")` fail. The child reads the file with `readBinary`, which asks, and attaches the result with `attachmentFromBase64`. A call that breaks these rules fails, and nobody is asked. A child's own children are held to them too.

`setEnv` always fails in such a child. Some environment variables say where a model call goes. For example, the OpenAI library reads `OPENAI_BASE_URL`.

Set both options, as above. `restrictChildModelCalls` covers model calls only, and with `"pass"` a child can still approve its own `fetch`.

This limits where a call goes. It does not limit what a model provider does with it, such as a web search the provider runs.

### Running a child in a sandbox

On macOS, a TypeScript program that hosts your agent can start the programs it runs with `run`, `runCode` and similar functions inside a sandbox. The operating system then limits which files the child reads and writes and which sites it reaches, whatever its code does.

```ts
import { nodeHost } from "agency-lang/runtime";
import { main } from "./agent.js";

const work = "/Users/me/agent-work";
const host = nodeHost({
  sandbox: {
    writable: [work],
    protected: [],
    pinned: [],
    unreadable: ["/"],
    readable: [work],
    hidden: [],
    environment: { TMPDIR: work },
    hosts: ["api.example.com"],
  },
});

await main({ host, hostConfig: { sandbox: { containChildren: true } } });
```

This child reads and writes in `/Users/me/agent-work`, and reaches `api.example.com` and nothing else. Agency adds the files it needs to start the child, and code you installed in `node_modules`, to what it may read.

- **The child has none of your keys.** They are left out of its environment and its settings, so `llm()` fails in it. Give it a [function your host provides](/guide/expected-functions) for work that needs a key.
- **Programs it starts are in the same sandbox.** It can use `run` and `runCode`, and what they start has the same limits.
- **Pass it source, not compiled programs.** It can only `run` what it compiled itself, and your program can't `run` what it compiled.
- **It has a temporary folder of its own**, which `TMPDIR` names. The folder is deleted when the child ends or pauses.
- **It can't change installed packages.** The `node_modules` folders that Agency is installed in stay read-only, so `npm install` fails there.
- **`spawn` is not covered.** It starts a program outside the sandbox when your main program calls it. Reject `std::spawn` in your policy if your agent shouldn't use it.
- **There is no fallback.** If the host has no sandbox, or the computer isn't a Mac, the child isn't started and `run` returns a failure. Pass the same `host` on every resume.

### Letting a child use TypeScript

A child's code can't import TypeScript. If you have a pack of Agency functions that call TypeScript, name its folders when you start the run, along with `containChildren`:

```ts
const pack = "/Users/me/packs/aws";

await main({
  host,
  hostConfig: {
    sandbox: {
      containChildren: true,
      trustedModules: [{ source: `${pack}/src`, compiled: `${pack}/dist` }],
    },
  },
});
```

`source` holds the `.agency` files, and `compiled` holds the JavaScript your build made from them. Both paths are absolute. If the two sit side by side, name the same folder twice.

Your agent can now call the pack:

```ts
const buckets = runFunction(
  { kind: "file", dir: "/Users/me/packs/aws/src", filename: "s3.agency" },
  "listBuckets"
)
```

The `std::run` interrupt lists each file of yours the child loads, in `trustedModules`, so a handler or a policy can refuse it.

Before you trust a pack, know what limits it:

- **The pack's TypeScript asks nobody.** It can do anything the sandbox allows, and it can call your [host functions](/guide/expected-functions) without their interrupts. The sandbox's folders and sites, and the functions you provide, are the limits.
- **Every program in the run can call every function the pack exports.** Don't export a function that is safe only after another one has checked something.
- **Make the pack's `node_modules` readable** in your sandbox, if they aren't inside `compiled`.
- **The network goes through a proxy.** The child's environment says where it is, and a library has to use it. For the AWS SDK, pass an agent that reads the environment, which needs Node 22.21 or 24.5 or newer:

  ```ts
  new S3Client({
    requestHandler: new NodeHttpHandler({
      httpsAgent: new https.Agent({ proxyEnv: process.env }),
    }),
  });
  ```

`unansweredChildInterrupts`, `restrictChildModelCalls` and `containChildren` cover child processes only. An agent you [connected to](/guide/connecting-agents) still decides with its own handlers and policy first.

## Handlers and branches

A handler applies only inside the branch that registered it. In a `fork`, a `parallel` block, or an `async` call, a handler inside one branch answers that branch's interrupts and none of its siblings'. A handler around the whole block answers every branch.

```ts
node main() {
  parallel {
    seq {
      readNotes() with approve   // answers readNotes's interrupts only
    }
    writeReport()                // its interrupts go to the user
  }
}
```

The same goes for two tools the model calls in one round: a handler inside one tool does not answer the other. `.preapprove()` follows the same rule.

## Handlers and spawned processes

A handler answers the interrupts raised while its block runs. A process started with [`spawn`](/guide/spawning-processes) keeps running after the block has ended, so the handler cannot answer what that process does.

```ts
import { spawn } from "std::agency"

node main() {
  // Approves starting report.agency. It approves nothing that
  // report.agency does once it is running.
  spawn("./scripts", "report.agency") with approve
}
```

The spawned process answers its own interrupts, with the handlers in its own code and the policy you gave it when you started it.

## Handlers and other agents

A handler also sees interrupts that another agent raised. When your program calls an agent it [connected to](/guide/connecting-agents), and that agent was given the `parent` scope, the agent's interrupts come back to your program, and every handler around the call is asked about them.

Such an interrupt has `intr.from`, which says where it came from. On an interrupt your own program's code raised, `intr.from` is `null`.

```ts
handle {
  callTheOtherAgent()
} with (intr) {
  if (intr.from != null) {
    // Another agent is asking. intr.from.name is what it calls itself,
    // and intr.from.address is the address your program connected to.
    return pass()
  }
  return match (intr.effect) {
    "std::read" => approve()
    _ => pass()
  }
}
```

The other agent wrote the interrupt's effect, message and data, so a handler that approves by any of those approves whatever that agent chooses to send. Check `intr.from` first. Your own runtime sets `intr.from`, from the connection the interrupt came over. The `address`, `groups` and `connection` in it can be trusted. The `name` is what the agent says about itself.

`with approve` and `.preapprove()` approve everything inside them. Around a call to an agent that holds the `parent` scope, they approve what that agent does too:

```ts
// Approves every interrupt the other agent raises during this call.
callTheOtherAgent() with approve
```

A [policy](/guide/policies#rules-for-other-agents) is stricter: a policy rule never matches another agent's interrupt unless the rule says which agent it is for.

## Raising interrupts inside a handler function

Lets start with some terminology:

```ts
handle {
  // this is the "handler body"
} with (data) {
  // this is the "handler function"
}
```

You can raise interrupts inside a handler body – that is the entire purpose of the handler. You can also raise interrupts inside the handler function. That is the part where you would catch and handle an interrupt, but you can raise interrupts there as well. Any interrupt raised in the handler function needs to be handled by an outer handler wrapping the inner handler:

```ts
// outer handler
handle {
  // inner handler
  handle {
    // this is the "handler body"
  } with (data) {
    // this is the "handler function"
    raise interrupt("This is an interrupt raised inside the handler function")
  }
} with (data) {
  // That interrupt can get handled here.
}
```

A handler function never triggers for an interrupt raised in itself because that could go into an infinite loop.

::: warning
One important note about interrupts raised inside handler functions: *you have to respond to them in code*. You cannot propagate them to a user. If any interrupt raised in the handler function gets propagated to a user, either using the `propagate` keyword or because that interrupt was simply not responded to, that would be an error.
:::
