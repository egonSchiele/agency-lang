---
name: Partial Function Application
description: Explains Agency's `.partial()` method for creating new functions with some parameters pre-filled.
---

# Partial Function Application (PFA)

Partial function application, or PFA, is another way to make it safe to read and write files. Here's how it works. The `read` function has this signature.

```ts
read(file: string, offset: number = 0, limit: number = 0, allowedDirs: string[] = [], ...): Result
```

Besides `file`, `read` takes lists that limit which files it may touch. Instead of calling this function, I can choose to lock one of them.

```ts
const readFromTmp = read.partial(allowedDirs: ["/tmp"])
```

`readFromTmp` is now a new function. The model passes the file, and an `offset` and `limit` if it wants a range. The `allowedDirs` list is locked to `["/tmp"]`, so the tool refuses any file outside `/tmp`.

Now I can give this function to an LLM, and it will only be able read files from the `/tmp` directory! Partial application lets you make a new function where some of the arguments are already filled in. 

Things to note:
- You use `.partial()` for PFAs.
- You *have* to specify named args. You can't use positional args, like `read.partial(["/tmp"])`. You have to use `read.partial(allowedDirs: ["/tmp"])`.

## Preapprove

`readFromTmp` will still raise an interrupt. You have three options:

- You could continue asking for user approval
- You could use the `with approve` shorthand syntax and auto-approve, since now it can only read from the `/tmp` directory.
- You could preapprove all interrupts for this function using `.preapprove()`:

```ts
const readFromTmp = read.partial(allowedDirs: ["/tmp"]).preapprove()
```

`.preapprove()` is a method that you can call on any function, not just PFAs. It will return a new function, with all interrupts raised by that function automatically approved.

## Docstrings and JSON schemas

When we send a tool to an LLM, we're really sending some information:
- what parameters to call this tool with
- what this tool returns
- an optional tool description, which is the docstring.

If you use PFA to lock one of the arguments, it won't be sent to the LLM. With our `read` function, if we send the `read` function directly, the LLM can pass in the limit lists too. But if we send `readFromTmp`, it will know to pass in the file, an offset and limit for a range, and the other lists, which can only narrow what it may read. It won't even know that the `allowedDirs` parameter existed.

But what if your docstring talks about the directory parameter? If you mention any parameters in the function docstring, those parameters will get stripped from the docstring for you automatically, as long as you use the `@param name - description` format. Example:

```agency
def readFile(file: string, dir: string): string {
  """
  Reads a file from the filesystem.
  @param file - The file to read
  @param dir - The directory to read from
  """
  // ...
}
```

When you use `.partial()`, any `@param` lines in the function's docstring for bound parameters are automatically stripped.

[`agency doc`](/cli/doc#parameter-descriptions) uses the same entries to fill the
Description column in the generated parameter table. You can wrap a description
onto following lines. A blank line ends the entry. Entries inside fenced code
examples remain part of the example, including when the example is inside a
parameter description. A blank line inside a fence does not end the entry.

### Custom descriptions with `.describe()`

If you want to override the docstring completely, use `.describe()`:

```ts
const add5 = add.partial(a: 5).describe("Adds 5 to any number")
```

## Renaming tools with `.rename()`

`.partial()` and `.describe()` keep the original function's **name**. That
matters when you pass several derived copies of one function to the same
`llm(...)` call:

```ts
const readFromTmp = read.partial(allowedDirs: ["/tmp"])
const readFromHome = read.partial(allowedDirs: ["/home"])
const result = llm("read some files", { tools: [readFromTmp, readFromHome] })
```

Here, the LLM will see the same name for both `readFromTmp` and `readFromHome` – `read`. Each tool must have a unique name. Use `.rename()` to give each tool a unique name:

```ts
const readFromTmp = read.partial(allowedDirs: ["/tmp"]).rename("readFromTmp")
const readFromHome = read.partial(allowedDirs: ["/home"]).rename("readFromHome")
```

If you write your functions well, users can use PFA to restrict its capabilities in all sorts of useful ways before handing the function to an agent.

For example, the standard library has [functions for sending email](/stdlib/messaging/email.html#sendwithresend), and they have allowList and blockList parameters that you can use to set who the LLM can send the email to.

