---
name: "learnTool"
description: "The `learn` tool: it learns functions from an Agency file or a"
---

# learnTool

stdlib module as tools for the rest of the run.

  `learn` is an ordinary tool. A caller adds `learnTools()` to its tools and
  sends `learnPrimer()` as a system message. The caller passes its tools to
  `llm` as a function that ends with `...getGeneratedTools()`, so the loop
  asks it for the list again after the round in which `learn` ran, and the
  next request offers the learned tools.

  Reading the stdlib folder raises the ordinary read effects. `learn`
  raises `std::run` to inspect the file, and each call of a learned tool
  raises `std::run` and then the function's own effects. Learned tools
  belong to the run (`std::agents/lib/learning`).

## Functions

### learnPrimer

```ts
learnPrimer(): string
```

Return the lines that tell the model it can gain tools, where the
  stdlib's Agency files are, and where the list of the ones worth learning
  is. Built in a function: the lines hold the install path.

**Returns:** `string`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/lib/learnTool.agency#L23))

### learnTools

```ts
learnTools(): any[]
```

Return the `learn` tool, for a caller to add to its tools. Send
  `learnPrimer()` as a system message with it, so the model knows where
  the tools are.

**Returns:** `any[]`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/lib/learnTool.agency#L36))
