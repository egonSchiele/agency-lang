# Architecture review: keep progress notes out of the answer

Reviewed 2026-12-17. It covers the plan `2026-12-17-progress-notes-out-of-the-answer.md` (agency-lang, smoltalk, the Perry version bump) and the Perry change that shows notes beside tool calls, which was small enough to build without a plan.

**Verdict:** build it, with one piece cut. The plan is updated to match.

## Findings on the plan

### 1. Cut the new stream chunk (changes the plan)

The plan added a `commentary` chunk to smoltalk's `StreamChunk`, then a matching event, a test and a guide entry in agency-lang.

Nothing would use it. Perry doesn't stream, and no agent in the standard library turns streaming on. It would also change a public type that other programs may switch over.

**Now:** a stream keeps sending notes as `text` chunks, as it does today. Only the finished result separates them. Task 3 shrinks to a version bump.

**What this leaves out:** a program that streams can't tell a note from the answer until the reply ends. Showing notes live between OpenAI's own web searches needs that, so the chunk belongs in the plan for that feature. Both bugs in this plan are still fixed in full.

### 2. The smoltalk fix is the bigger one

The plan presented the two fixes as equals. They aren't. These standard library agents also use OpenAI's web search:

- `coding`, `data`, `explorer` and `oracle` return plain text, so their answers can start with stuck-on notes too.
- `review` and `expert` return typed data. A note in front of their JSON fails validation, and the model is asked again, which costs a call.

Task 1 fixes one agent. Task 2 fixes all of them.

### 3. One agency-lang release, not two

With the chunk gone, agency-lang's part is a four-line change and a version bump. They go in one pull request, after smoltalk is published. If smoltalk's live check fails, Task 1 goes out alone.

### 4. Too much documentation for the size

The smoltalk README and the streaming guide don't need an entry for one optional field. The changelog and the type's own comment are enough.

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
