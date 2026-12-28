# Keep an effect's `@always` fields when a connected agent's call pauses

The owner approved this change before the plan was written.

## The problem

An agent declares which fields an "always approve when" rule pins:

```
@always(libraryId, bookId)
effect wodehouse::readChapter { libraryId: string, bookId: string, chapterId: string }
```

A program that calls the agent over a connection with the `parent` scope is asked about each interrupt twice:

1. **While the call runs.** The `interrupt` line carries the fields, as `alwaysScope`.
2. **After the call pauses,** when no handler or rule answered. The `interrupted` line has no `alwaysScope`.

An app shows its prompt from the second one. `promptOptions` then looks the effect up in the app's own registry, by name. It finds nothing, so the person is not offered "always approve when". Or it finds this program's declaration of an effect with the same name, and offers the wrong fields.

## The change

- **The program that raises puts `alwaysScope` on the interrupt when it pauses.** Every copy after that keeps it: the served agent's stored pause, the `interrupted` line, the caller's surfaced interrupt, and the host's saved JSON.
- **A handler sees it too** on another agent's interrupt, so `cliPolicyHandler` and an app's prompt offer the same thing.
- **The prompt reads the fields from the interrupt** when the interrupt has a `from`. The program's own interrupts are read as they are today: the `fields:` override, then the registry.
- **An agent in the middle passes the fields on.** It never replaces them with its own declaration of the same name.

The person approves reads of one book, and the policy gets:

```json
{
  "wodehouse::readChapter": [
    {
      "match": { "libraryId": "L", "bookId": "B", "from.address": "http://127.0.0.1:8700" },
      "action": "approve"
    }
  ]
}
```

The policy format does not change.

## What another agent's fields may not do

The other agent wrote the fields and the values, so they are checked each time a prompt reads them.

- **They never go in the registry,** which is one for the whole process. This includes an agent's interrupt that a child process relayed.
- **A list that is missing or malformed gives no scoped option.** So does one with more than 32 fields, a field named twice, a name that starts with `from.`, or a name a rule reads from somewhere other than the data (`origin`, `message`, `__proto__`).
- **A value that a rule could not match, or would match too widely, gives no scoped option.** It is never dropped from the rule, because a rule with one field fewer is wider.
- **A path is a folder on the other agent's machine.** So there is no folder step and no "all reads" option. A path written as `.` or `<home>` gives no scoped option, because a rule reads those as folders here.

## Decisions

- **The check for folders that are too broad stays on.** A rule for `@alwaysUnder` leaves out the subfolders when the path equals this Mac's home folder, or holds it. For an agent on another machine that check means little, but it only ever narrows a rule. Connected agents often run on the same Mac, and there it is what keeps `~/.ssh` out of a saved rule.
- **An empty `fields:` override still turns the option off** for another agent's effect. An override that names fields is ignored for one.
- **A malformed `alwaysScope` on a line is read as missing.** The call carries on and the person can still approve once.

## Older versions

- **An older agent** sends no `alwaysScope` when it pauses. The caller offers "always approve" and "always reject" for the whole effect, and no scoped option. Before this change it could offer one from its own declaration of the same name. That was the bug.
- **An older caller** drops the field it does not know.

## Tests

- `tests/agency-js/connection-parent`: a real served agent pauses, the interrupt goes through JSON, the person picks "always approve when", and the next call with the saved policy does not pause. A call with another value does.
- Plain functions: all three tags, the same effect name with other fields here, each kind of bad scope, an old sender, and forwarding through an agent in the middle.
