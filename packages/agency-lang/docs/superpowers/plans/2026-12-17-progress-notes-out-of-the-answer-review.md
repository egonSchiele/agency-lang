# Architecture review: keep progress notes out of the answer

Reviewed 2026-12-17. It covers the plan `2026-12-17-progress-notes-out-of-the-answer.md` (agency-lang, smoltalk, the Perry version bump) and the Perry change that shows notes beside tool calls, which was small enough to build without a plan.

**Verdict:** build it. The review suggested cutting one piece, and the owner kept it. The plan is updated with the rest.

## Findings on the plan

### 1. The new stream chunk: kept

The plan adds a `commentary` chunk to smoltalk's `StreamChunk`, and a matching event in agency-lang. The review suggested cutting it, because nothing streams today.

**The owner's decision (2026-12-17): keep it.** The code is small. Adding it later would mean another smoltalk release, a wait for npm, another agency-lang release and another wait. With it in now, live notes between web searches become a change in Perry alone.

**What it costs:** a program that streams today gets notes as `text`. They will come as `commentary`, so a listener that prints only `text` stops printing them. Both changelogs say so.

### 2. The smoltalk fix is the bigger one

The plan presented the two fixes as equals. They aren't. These standard library agents also use OpenAI's web search:

- `coding`, `data`, `explorer` and `oracle` return plain text, so their answers can start with stuck-on notes too.
- `review` and `expert` return typed data. A note in front of their JSON fails validation, and the model is asked again, which costs a call.

Task 1 fixes one agent. Task 2 fixes all of them.

### 3. One agency-lang release, not two

Both agency-lang tasks go in one pull request, after smoltalk is published. If smoltalk's live check fails, Task 1 goes out alone.

### 4. Too much documentation for the size

The smoltalk README and the streaming guide don't need an entry. The changelog, the types' own comments and one line in the list of `onStream` events are enough.

## Checked, and kept as planned

- **Fix the one `any`, not the language.** `let answer: any = llm(...)` appears once in the standard library and nowhere in Perry's agents. A compiler warning or a change to how `any` works would cost more than the one edit.
- **Notes stay in `output` when there is no answer.** It looks inconsistent, but every other provider returns text beside a tool call as `output`. Agency's trace reads it there, and so does Perry's new change.
- **A `commentary` field, though no screen reads it.** Without it the notes would vanish from the run log as well. `rawData` already exists, but Agency saves that on the message and in every checkpoint.
- **The name.** Agency and Perry say "note" and OpenAI says "commentary". smoltalk uses the provider's word, as it does elsewhere.
- **Effect on saved conversations.** The next turn no longer sends the notes back to the model. OpenAI's SDK advises sending them back with their `phase`. smoltalk already drops `phase`, so this is a known limit and not a new one.

## Findings on the Perry change

- **A note is a field of its tool call, not a new kind of row.** A new row would end the run of calls it sits in. "3 of 4 complete" would restart at each note, and long runs would stop folding. As a field, it also needs no change to group chats, saved chats or `perry -p`.
- **Long work still shows notes.** A run of more than six calls folds into one line, so the latest note shows under that line while the agent works.
- **Cost.** Each update sends the whole chat, so a note is cut at 500 characters. The middle length in the log is 98.
- **Known limit.** A reopened chat has no notes, because it has no tool rows either.

## Anti-pattern check

Run on 2026-12-17 against the shared catalog and both repos' own lists. Each finding is fixed in the plan.

- **Duplicating existing code.** The plan's `responsesText` had its own message type, its own logprob filter and its own way to join notes. It now takes the output items and uses `ResponsesOutputItem`, `responsesOutputLogprobs` and `joinReasoningTexts`.
- **Order-dependent mutable state.** The stream path kept a second record of every message, filled in by four events, beside the list of finished items it already had. It now keeps only the message being written.
- **Imperative code everywhere.** Two places decided what counts as a note: the function and the stream loop. `isCommentary` is now the only code that reads `phase`.
- **Useless special cases.** The sync path fell back to `response.output_text` when there were no messages. The SDK builds that field from the same messages, so the fallback is gone.
- **Imperative code everywhere, in the tests.** The same cases were written out for the function, the sync path, the stream path and the subscription client. They are now one list that all four run.

Left on purpose: Task 1 keeps `let answer: any`. The failure checks after it return that variable as a `Result`, and a `string` there doesn't typecheck.
