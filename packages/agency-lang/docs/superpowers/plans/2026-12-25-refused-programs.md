# A sandbox that refuses some programs

This is part of Perry's Mock-ups plan. The whole plan, with its review, is on Perry's `mockups-pack` branch: `docs/superpowers/plans/2026-12-25-mockups-pack.md`.

A web browser started in the sandbox crashes, and macOS shows the person a "quit unexpectedly" dialog. Perry will list the browsers, so that starting one fails cleanly and never crashes.


### What changes

`ShellSandbox` in `lib/host/host.ts` gets one optional field, with a type of its own:

```ts
/** Programs a sandboxed command may not start. */
export type RefusedPrograms = {
  /** A path that is a folder refuses every program inside it, such as an app bundle. */
  paths: string[];
  /** Added to the failure note as written: what to do in their place. */
  note: string;
};

export type ShellSandbox = {
  // ...the fields it has now...
  refusedPrograms?: RefusedPrograms;
};
```

`seatbeltProfile` in `lib/host/node/seatbelt.ts` adds one rule to its `rules` when `paths` isn't empty. `(allow process-exec)` is in `SEATBELT_BASE` (`seatbeltBase.ts`), and the rules come after the base, so this later rule wins:

```lisp
(deny process-exec (subpath (param "REFUSED_0")) (subpath (param "REFUSED_1")))
```

The paths go in as `-D` parameters, as the other path lists do, so a path with a quote in it can't break the profile.

`sandboxNote` in `lib/host/sandboxNotes.ts` adds `note` as written when `paths` isn't empty. Agency says nothing of its own about what was refused or why. That is the caller's to say.

### What I measured

I ran headless Chrome under Perry's sandbox profile. With nothing changed, Chrome crashes with `SIGABRT`. This is the crash that makes the macOS dialog.

1. Hiding `Google Chrome.app` from reads (`hidden`): Chrome still starts, then crashes loading its own library.
2. `(deny process-exec (subpath ".../Google Chrome.app"))`, with Chrome started from `bash`: `Operation not permitted`, exit 126, no crash.
3. The same rule, with Chrome started by a `node` script: `spawn EPERM`, no crash.

So `hidden` doesn't help, and Perry needs this rule. The rule also catches a script that starts Chrome through Playwright or Puppeteer, which is what the chat's first try did.

The seatbelt sandbox is macOS only. On other systems the field does nothing.

### Tests (agency-lang)

1. `seatbelt.test.ts`: the profile has the deny rule and the parameters when `paths` has entries, and no rule without them. Plain function.
2. `seatbelt.mac.test.ts`: one live test. Start `/bin/echo` with `/bin` refused, and check that it fails with "Operation not permitted". It's fast, and it doesn't need a browser.
3. The `sandboxNote` test: the note appears only with `paths`.

### What is bundled with it

Nothing else is needed upstream for this work.

