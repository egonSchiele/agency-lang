---
name: Interrupts
description: Introduces Agency's interrupt feature for pausing execution and asking for user approval.
---

# Interrupts

Interrupts let you pause your code and ask for user approval.

```ts
def writeFile(filename: string, content: string) {
  raise interrupt(`Are you sure you want to write to this file?: ${filename}`)
  // write to file
}
```

A lot of functions in the Agency Standard Library raise interrupts, such as the `read` and `write` functions. Earlier, we had just auto-approved reading a file with the shorthand `with approve` syntax. Here's an example where we ask the user for approval instead.

```ts
node main() {
  handle {
    const results = read("./README.md")
    print(results)
  } with (data) {
    printJSON(data)
    const decision = input("Do you want to continue? (yes/no): ")
    if (decision == "yes") {
      return approve()
    }
    return reject()
  }
}
```

There's a couple new things here that we will discuss in detail, but here's a quick summary for now:
1. We wrap the code that could throw an interrupt inside a `handle` block.
2. If an interrupt is raised, we print it.
3. We ask for user input using the `input` function.
4. If the user approves, we return `approve`.
5. Otherwise, we return `reject`.

Now you might be thinking, "couldn't I just use the `input` function to ask the user for input directly?".

Or you might be thinking, "so the user has to approve every little action? That doesn't seem like a very good user experience."

We'll address both of these questions, but lets look at a couple more examples of interrupts first.

## Other ways to approve or reject interrupts

### Shorthand syntax

We had seen this earlier.

```ts
const results = read("./README.md") with approve
```

### Shorthand syntax with a block

```ts
handle {
  const results = read("./README.md")
  print(results)
} with approve
```

### Named function as handler

```ts
def handleInterrupt(data: any) {
  return approve()
}

handle {
  const results = read("./README.md")
  print(results)
} with handleInterrupt
```

## Asking for user input

You can also use interrupts to get user input:

```ts
def writeFile(content: string) {
  const filename = interrupt("Where do you want to write this content?")
  // write to file
}
```

Now when you call `approve`, pass in the filename as an argument:

```ts
handle {
  const filename = writeFile("Hello, world!")
  print(`Wrote to file: ${filename}`)
} with (data) {
  // filename = "myfile.txt"
  return approve("myfile.txt")
}
```

## Rejecting with a message

When you reject an interrupt, it gets rejected with a generic "interrupt rejected" error. You can reject with a specific message if you would like instead.

```ts
handle {
  const filename = writeFile("Hello, world!")
  print(`Wrote to file: ${filename}`)
} with (data) {
  return reject("Don't write any files to disk!")
}
```

## Interrupts in tool calls

Interrupts get raised in tool calls as well. This is what makes them such critical safety infrastructure. You remember that when we read a file, we approved our own read:

```ts
const result = read("./README.md") with approve
```

But suppose you passed the `read` and `write` functions to an LLM instead to use as tools:

```ts
const result = llm("summarize README.md", tools: [read, write])
```

You wouldn't want it to be able to read and write *any* file on your file system. With interrupts, it will need to ask you for permission before reading or writing any file.

All of these examples so far involve auto-approving or asking the user for input. Let's see other ways to make reads and writes safe without needing user input.

## What happens when you approve or reject an interrupt?

- When you approve, that function or node keeps executing as normal.
- If you reject, that function or node halts execution immediately, and returns a failure. 
- If you reject an interrupt during a tool call, the tool halts execution immediately and we send a message to the LLM explaining that the tool call was rejected.
- If you reject with a message, and the interrupt was raised by a tool call, then your message will get sent to the LLM along with the rejection.

## An interrupt in a condition

This program has a mistake, and Agency refuses to compile it:

```ts
def confirmDelete(): boolean {
  return interrupt("Delete the files?")
  return true
}

node main() {
  if (confirmDelete()) {
    print("deleted")
  }
}
```

If you reject the interrupt, `confirmDelete` returns a failure. A failure counts as true in a condition, so the program would print "deleted" after you said no.

Use `catch` to turn the failure into `false`:

```ts
if ((confirmDelete() catch false)) {
  print("deleted")
}
```

Keep the parentheses around the `catch`. Without them, `confirmDelete() catch false && ready` means `confirmDelete() catch (false && ready)`.

If the function returns a boolean, you can also compare with `true`:

```ts
if (confirmDelete() == true) {
  print("deleted")
}
```

Agency refuses the call in these places:

- the condition of an `if`, an `else if`, a `while`, or an `if ... then ... else`
- a guard in a `match` arm
- after `!`
- on the left of `&&` or `||`, such as `confirmDelete() && deleteFiles()`
- on the right of `&&` or `||`, when the whole expression is a condition

You can still use a function that handles the rejection itself:

```ts
def notesExist(): boolean {
  const notes = read("notes.txt")
  return isSuccess(notes)
}

node main() {
  if (notesExist()) {
    print("found")
  }
}
```

A decorator that handles the rejection does not count. Agency still refuses the call, because many decorators return the failure unchanged and Agency does not check which kind yours is.

### What Agency can't see

Agency finds these calls by the function's name. It does not refuse the programs below, and each one does the wrong thing after you reject:

```ts
const allowed = confirmDelete()
if (allowed) { ... }                       // a stored result

if (holder.confirm()) { ... }              // a method
if (ask()) { ... }                         // a function in a variable or a parameter
if (confirmDelete() != false) { ... }      // also == false and ?? false
if (try confirmDelete()) { ... }

filter(files) as file {                    // also find, some and every
  return confirmDelete()
}
[file for file in files if confirmDelete()]
```

It also misses a function that passes the rejection on in one of these ways:

```ts
const answer = confirmDelete()
return answer

return if ready then confirmDelete() else false
return match (ready) {
  true => confirmDelete()
  _ => false
}
return guard(cost: 1.0) { ... }            // with an interrupt inside
```

Functions imported from TypeScript are not checked either. Add `catch false` to the call in all of these places.
