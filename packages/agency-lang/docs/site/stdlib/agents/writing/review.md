---
name: "review"
description: "Review prose for readability using built-in or caller-supplied guidelines."
---

# review

Pass prose or a request naming files. The reviewer reports findings and
can apply edits when the request explicitly asks for them. Separate passes
look for unnecessary passages, verbal tics, and readability problems.

By default, a failed review returns no findings, and one the budget stopped
returns the findings of the passes that finished. Pass `failOpen: false` to
get a failure instead.

## Types

### WritingReviewEvalInput

What an eval hands the reviewer: the task the text was written for, and
  the file holding that text, seeded into the working directory by the
  test's `files/`. The shape the `evals/writing-review` suite uses as its
  input.

```ts
/** What an eval hands the reviewer: the task the text was written for, and
  the file holding that text, seeded into the working directory by the
  test's `files/`. The shape the `evals/writing-review` suite uses as its
  input. */
export type WritingReviewEvalInput = {
  assignment: string;
  sourceFile: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/writing/review.agency#L528))

## Functions

### buildTools

```ts
buildTools(fileLimits: FileLimits | null = null): any[]
```

Return the writing reviewer's file editing, skill, and communication tools.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| fileLimits | `FileLimits \| null` | null | File limits bound on the file tools, or null for none |

**Returns:** `any[]`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/writing/review.agency#L350))

### writingReviewAgent

```ts
writingReviewAgent(
  text: string,
  task: string = "",
  guidelines: string = "",
  context: string = "",
  maxCost: number = $5.00,
  maxTime: number = 10m,
  model: string = "",
  provider: string = "",
  session: string = "",
  extraTools: any[] = [],
  failOpen: boolean = true,
  fileLimits: FileLimits | null = null,
): Result<Feedback[]>
```

Review prose for readability and return findings, applying edits only when requested.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| text | `string` |  | Prose or a request naming files, explicitly asking for edits if wanted. |
| task | `string` | "" | The intended reader and what the text must communicate. |
| guidelines | `string` | "" | Writing guidelines that override conflicting built-in review rules. |
| context | `string` | "" |  |
| maxCost | `number` | $5.00 | Cost budget in USD. |
| maxTime | `number` | 10m | Time budget in milliseconds. |
| model | `string` | "" | Model override, or "" for the ambient model. |
| provider | `string` | "" | Provider for the model override, ignored when model is empty. |
| session | `string` | "" | Name a conversation for the main review, or "" for an isolated thread. |
| extraTools | `any[]` | [] | Tools added to the main review only. |
| failOpen | `boolean` | true | False makes a failed or unfinished review return a failure instead of the findings it has. |
| fileLimits | `FileLimits \| null` | null | File limits bound on the file tools, or null for none. |

**Returns:** `Result<Feedback[]>`

**Throws:** `std::guard`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/writing/review.agency#L407))
